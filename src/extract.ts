import * as THREE from "three";

import { StableIdRegistry } from "./ids.ts";
import type {
  AssetBatch,
  CameraFrame,
  ExtractionResult,
  ExtractionWarning,
  GeometryAsset,
  GeometryAttributeAsset,
  InstancedRenderInstance,
  LightFrame,
  MaterialAsset,
  RenderInstance,
  TextureAsset,
} from "./ir.ts";
import {
  createDefaultLowerers,
  type LoweringContext,
  type RenderLowerer,
} from "./lowerers.ts";

export interface BridgeUserData {
  kind?: "auto" | "skip";
}

export interface RaythreeExtractorOptions {
  lowerers?: RenderLowerer[];
}

/** Per-call options for {@link RaythreeExtractor.extract}. */
export type RaythreeExtractCallOptions = {
  /**
   * When `true`, skip `scene.updateMatrixWorld(true)` because the caller already
   * ran it for this frame (e.g. two eye extractions from the same snapshot).
   */
  skipSceneMatrixWorldUpdate?: boolean;
  /**
   * Optional per-object visitor invoked during `scene.traverseVisible` so callers
   * can piggyback UI extraction onto the same single scene walk. Returning `false` keeps the object
   * itself (not its children) from the lowerers, for objects the caller draws in its own way.
   */
  onVisitObject?: (object: THREE.Object3D) => void | false;
};

export class RaythreeExtractor {
  private readonly ids = new StableIdRegistry();
  private readonly lowerers: RenderLowerer[];
  private readonly geometryRevisions = new WeakMap<THREE.BufferGeometry, number>();
  private readonly materialRevisions = new WeakMap<THREE.Material, number>();
  private readonly textureRevisions = new WeakMap<THREE.Texture, number>();

  constructor(options: RaythreeExtractorOptions = {}) {
    this.lowerers = options.lowerers ?? createDefaultLowerers();
  }

  extract(
    scene: THREE.Scene,
    camera: THREE.Camera,
    callOptions?: RaythreeExtractCallOptions,
  ): ExtractionResult {
    if (!callOptions?.skipSceneMatrixWorldUpdate) {
      scene.updateMatrixWorld(true);
    }
    camera.updateMatrixWorld(true);

    if ((camera as THREE.PerspectiveCamera).isPerspectiveCamera) {
      (camera as THREE.PerspectiveCamera).updateProjectionMatrix();
    } else if ((camera as THREE.OrthographicCamera).isOrthographicCamera) {
      (camera as THREE.OrthographicCamera).updateProjectionMatrix();
    }

    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();

    const assets: AssetBatch = {
      geometries: [],
      materials: [],
      textures: [],
    };
    const warnings: ExtractionWarning[] = [];

    const context: LoweringContext = {
      getNodeId: (object) => this.ids.getNodeId(object),
      ensureGeometry: (geometry) => this.ensureGeometry(geometry, assets),
      ensureMaterial: (material) => this.ensureMaterial(material, assets),
      warn: (warning) => warnings.push(warning),
    };

    const frame = {
      camera: this.extractCamera(camera),
      lights: [] as LightFrame[],
      instances: [] as Array<RenderInstance | InstancedRenderInstance>,
    };

    const onVisitObject = callOptions?.onVisitObject;
    const lowerObject = (object: THREE.Object3D): void => {

      if (object instanceof THREE.Light) {
        const light = this.extractLight(object);
        if (light !== null) {
          frame.lights.push(light);
        }
        return;
      }

      // Fast-skip plain Object3D/Group/UIKit Component containers before scanning lowerers.
      const renderable = object as THREE.Object3D & {
        isMesh?: boolean;
        isLine?: boolean;
        isPoints?: boolean;
        isSprite?: boolean;
      };
      if (!renderable.isMesh && !renderable.isLine && !renderable.isPoints && !renderable.isSprite) {
        return;
      }

      // A loop rather than `find`: this runs for every visible object every frame, and a closure
      // per object was a large share of the scene worker's garbage.
      let lowerer: RenderLowerer | undefined;
      for (const candidate of this.lowerers) {
        if (candidate.canLower(object)) {
          lowerer = candidate;
          break;
        }
      }
      if (lowerer === undefined) {
        if (this.shouldWarnForObject(object)) {
          warnings.push({
            nodeId: this.ids.getNodeId(object),
            objectName: object.name,
            objectType: object.type,
            reason: "No lowerer registered for this renderable object type.",
          });
        }
        return;
      }

      for (const instance of lowerer.lower(object, context)) frame.instances.push(instance);
    };
    // `traverseVisible` order (an object, then its children), carrying the `bridge: "skip"` state
    // down instead of walking every object's ancestors to find it.
    const visit = (object: THREE.Object3D, skipped: boolean): void => {
      if (object.visible === false) return;
      const isTaken = onVisitObject !== undefined && onVisitObject(object) === false;
      const isSkipped = skipped ||
        ((object.userData as Record<string, unknown>).bridge as BridgeUserData | undefined)?.kind ===
          "skip";
      if (!isSkipped && !isTaken) lowerObject(object);
      const children = object.children;
      for (let i = 0; i < children.length; i++) visit(children[i]!, isSkipped);
    };
    visit(scene, false);

    frame.instances.sort((left, right) => {
      if (left.renderOrder !== right.renderOrder) {
        return left.renderOrder - right.renderOrder;
      }
      if (left.transparent !== right.transparent) {
        return Number(left.transparent) - Number(right.transparent);
      }
      return left.nodeId - right.nodeId;
    });

    return { assets, frame, warnings };
  }

  private ensureGeometry(geometry: THREE.BufferGeometry, assets: AssetBatch): number {
    const revision = this.getGeometryRevision(geometry);
    const previousRevision = this.geometryRevisions.get(geometry);
    const geometryId = this.ids.getGeometryId(geometry);

    if (previousRevision === revision) {
      return geometryId;
    }

    const attributes: Record<string, GeometryAttributeAsset> = {};
    const attributesRecord = geometry.attributes as Record<
      string,
      THREE.BufferAttribute | THREE.InterleavedBufferAttribute
    >;
    for (const [name, attribute] of Object.entries(attributesRecord)) {
      if (!(attribute instanceof THREE.BufferAttribute)) {
        continue;
      }

      attributes[name] = {
        itemSize: attribute.itemSize,
        count: attribute.count,
        normalized: attribute.normalized,
        componentType: attribute.array.constructor.name,
        array: cloneNumericArray(attribute.array),
      };
    }

    let index: GeometryAsset["index"];
    if (geometry.index !== null) {
      index = {
        count: geometry.index.count,
        componentType: geometry.index.array.constructor.name,
        array: cloneIndexArray(geometry.index.array),
      };
    }

    const nextAsset: GeometryAsset = {
      id: geometryId,
      topology: "triangles",
      revision,
      debugLabel: geometry.name ? `${geometry.type}:${geometry.name}` : geometry.type,
      attributes,
      index,
    };

    if (geometry.boundingSphere !== null || geometry.attributes.position !== undefined) {
      geometry.computeBoundingSphere();
      geometry.computeBoundingBox();
      if (geometry.boundingSphere !== null) {
        const box = geometry.boundingBox;
        nextAsset.bounds = {
          center: [
            geometry.boundingSphere.center.x,
            geometry.boundingSphere.center.y,
            geometry.boundingSphere.center.z,
          ],
          radius: geometry.boundingSphere.radius,
          ...(box !== null && !box.isEmpty()
            ? {
              min: [box.min.x, box.min.y, box.min.z] as [number, number, number],
              max: [box.max.x, box.max.y, box.max.z] as [number, number, number],
            }
            : {}),
        };
      }
    }

    this.geometryRevisions.set(geometry, revision);
    assets.geometries.push(nextAsset);
    return geometryId;
  }

  private ensureMaterial(material: THREE.Material, assets: AssetBatch): MaterialAsset {
    const revision = this.getMaterialRevision(material);
    const materialId = this.ids.getMaterialId(material);

    const nextAsset = this.extractMaterial(material, materialId, revision, assets);
    if (this.materialRevisions.get(material) !== revision) {
      this.materialRevisions.set(material, revision);
      assets.materials.push(nextAsset);
    }
    return nextAsset;
  }

  private extractMaterial(
    material: THREE.Material,
    materialId: number,
    revision: number,
    assets: AssetBatch,
  ): MaterialAsset {
    const typedMaterial = material as THREE.Material & {
      color?: THREE.Color | number;
      emissive?: THREE.Color | number;
      colorNode?: {
        isConstNode?: boolean;
        value?: unknown;
      } | null;
      opacity?: number;
      transparent?: boolean;
      depthWrite?: boolean;
      depthTest?: boolean;
      colorWrite?: boolean;
      wireframe?: boolean;
      side?: number;
      blending?: number;
      roughness?: number;
      metalness?: number;
      map?: THREE.Texture | null;
      normalMap?: THREE.Texture | null;
      emissiveMap?: THREE.Texture | null;
      metalnessMap?: THREE.Texture | null;
      roughnessMap?: THREE.Texture | null;
    };

    const textures = [
      bindTexture("map", typedMaterial.map, assets, this.ids, this.textureRevisions),
      bindTexture("normalMap", typedMaterial.normalMap, assets, this.ids, this.textureRevisions),
      bindTexture("emissiveMap", typedMaterial.emissiveMap, assets, this.ids, this.textureRevisions),
      bindTexture("metalnessMap", typedMaterial.metalnessMap, assets, this.ids, this.textureRevisions),
      bindTexture("roughnessMap", typedMaterial.roughnessMap, assets, this.ids, this.textureRevisions),
    ].filter((value) => value !== null);

    return {
      id: materialId,
      revision,
      kind: classifyMaterial(material),
      baseColor: resolveMaterialBaseColor(
        material,
        typedMaterial,
        typedMaterial.opacity ?? material.opacity ?? 1,
      ),
      emissiveColor: typedMaterial.emissive !== undefined
        ? colorToTriplet(typedMaterial.emissive)
        : undefined,
      roughness: typedMaterial.roughness,
      metalness: typedMaterial.metalness,
      opacity: typedMaterial.opacity ?? material.opacity ?? 1,
      vertexColors: (material as { vertexColors?: boolean }).vertexColors === true,
      textures,
      uniforms: {
        toneMapped: material.toneMapped,
        fog: (material as { fog?: boolean }).fog ?? true,
      },
      state: {
        transparent: (typedMaterial.transparent ?? material.transparent) ||
          (typedMaterial.opacity ?? material.opacity ?? 1) < 0.999,
        depthWrite: (typedMaterial.depthWrite ?? material.depthWrite) ?? true,
        depthTest: (typedMaterial.depthTest ?? material.depthTest) ?? true,
        colorWrite: (typedMaterial.colorWrite ?? material.colorWrite) ?? true,
        cullMode: sideToCullMode(typedMaterial.side ?? material.side),
        blendMode: blendingToBlendMode(typedMaterial.blending ?? material.blending),
        wireframe: typedMaterial.wireframe ?? false,
      },
      debugLabel: material.type,
    };
  }

  private extractCamera(camera: THREE.Camera): CameraFrame {
    const position = new THREE.Vector3();
    camera.getWorldPosition(position);

    if ((camera as THREE.PerspectiveCamera).isPerspectiveCamera) {
      const perspective = camera as THREE.PerspectiveCamera;
      return {
        type: "perspective",
        viewMatrix: new Float32Array(camera.matrixWorldInverse.elements),
        projectionMatrix: new Float32Array(camera.projectionMatrix.elements),
        worldMatrix: new Float32Array(camera.matrixWorld.elements),
        position: [position.x, position.y, position.z],
        near: perspective.near,
        far: perspective.far,
        fovYRadians: THREE.MathUtils.degToRad(perspective.fov),
        zoom: perspective.zoom,
      };
    }

    const orthographic = camera as THREE.OrthographicCamera;
    return {
      type: "orthographic",
      viewMatrix: new Float32Array(camera.matrixWorldInverse.elements),
      projectionMatrix: new Float32Array(camera.projectionMatrix.elements),
      worldMatrix: new Float32Array(camera.matrixWorld.elements),
      position: [position.x, position.y, position.z],
      near: orthographic.near,
      far: orthographic.far,
      zoom: orthographic.zoom,
    };
  }

  private extractLight(light: THREE.Light): LightFrame | null {
    const id = this.ids.getNodeId(light);
    const color = colorToTriplet(light.color as THREE.Color | number | undefined);
    const position = new THREE.Vector3();
    light.getWorldPosition(position);

    if (light instanceof THREE.AmbientLight) {
      return {
        id,
        type: "ambient",
        color,
        intensity: light.intensity,
      };
    }

    if (light instanceof THREE.DirectionalLight) {
      const target = new THREE.Vector3();
      light.target.getWorldPosition(target);
      const direction = target.sub(position).normalize();
      return {
        id,
        type: "directional",
        color,
        intensity: light.intensity,
        position: [position.x, position.y, position.z],
        direction: [direction.x, direction.y, direction.z],
      };
    }

    if (light instanceof THREE.PointLight) {
      return {
        id,
        type: "point",
        color,
        intensity: light.intensity,
        position: [position.x, position.y, position.z],
        distance: light.distance,
        decay: light.decay,
      };
    }

    if (light instanceof THREE.SpotLight) {
      const target = new THREE.Vector3();
      light.target.getWorldPosition(target);
      const direction = target.sub(position).normalize();
      return {
        id,
        type: "spot",
        color,
        intensity: light.intensity,
        position: [position.x, position.y, position.z],
        direction: [direction.x, direction.y, direction.z],
        distance: light.distance,
        decay: light.decay,
        angle: light.angle,
        penumbra: light.penumbra,
      };
    }

    return null;
  }

  private shouldWarnForObject(object: THREE.Object3D): boolean {
    return (
      object instanceof THREE.Line ||
      object instanceof THREE.LineSegments ||
      object instanceof THREE.Points ||
      object instanceof THREE.Sprite
    );
  }

  private getGeometryRevision(geometry: THREE.BufferGeometry): number {
    let revision = 0;
    const attributesRecord = geometry.attributes as Record<
      string,
      THREE.BufferAttribute | THREE.InterleavedBufferAttribute
    >;
    for (const attribute of Object.values(attributesRecord)) {
      if (attribute instanceof THREE.BufferAttribute) {
        revision += attribute.version;
      }
    }
    revision += geometry.index?.version ?? 0;
    return revision;
  }

  private getMaterialRevision(material: THREE.Material): number {
    // R3F / WebGPU often toggles flags without bumping `material.version`. Raylib caches
    // `NativeMaterial` by `MaterialAsset.revision` — if we only keyed on `version` + wireframe,
    // depthTest/depthWrite changes (e.g. controller aim beam) would never re-sync and stayed
    // stuck on stale depth state (beam vanishes behind the keyboard).
    const m = material as THREE.Material & {
      wireframe?: boolean;
      transparent?: boolean;
      depthWrite?: boolean;
      depthTest?: boolean;
      colorWrite?: boolean;
      opacity?: number;
    };
    let bits = 0;
    if (m.wireframe === true) bits |= 1;
    if ((m.depthTest ?? true) === false) bits |= 2;
    if ((m.depthWrite ?? true) === false) bits |= 4;
    if ((m.transparent ?? material.transparent) === true) bits |= 8;
    if ((m.colorWrite ?? material.colorWrite ?? true) === false) bits |= 16;
    return material.version * 64 + bits;
  }
}

function cloneNumericArray(array: ArrayLike<number>): GeometryAttributeAsset["array"] {
  if (array instanceof Float32Array) return array.slice();
  if (array instanceof Float64Array) return array.slice();
  if (array instanceof Int8Array) return array.slice();
  if (array instanceof Int16Array) return array.slice();
  if (array instanceof Int32Array) return array.slice();
  if (array instanceof Uint8Array) return array.slice();
  if (array instanceof Uint8ClampedArray) return array.slice();
  if (array instanceof Uint16Array) return array.slice();
  if (array instanceof Uint32Array) return array.slice();
  throw new Error(`Unsupported attribute array type: ${array.constructor.name}`);
}

function cloneIndexArray(array: ArrayLike<number>): Uint16Array | Uint32Array {
  if (array instanceof Uint16Array) return array.slice();
  if (array instanceof Uint32Array) return array.slice();
  throw new Error(`Unsupported index array type: ${array.constructor.name}`);
}

function bindTexture(
  slot: string,
  texture: THREE.Texture | null | undefined,
  assets: AssetBatch,
  ids: StableIdRegistry,
  revisions: WeakMap<THREE.Texture, number>,
) {
  if (texture === null || texture === undefined) {
    return null;
  }

  const textureId = ids.getTextureId(texture);
  const revision = texture.version;
  const previousRevision = revisions.get(texture);
  if (previousRevision !== revision) {
    assets.textures.push(extractTexture(texture, textureId, revision));
    revisions.set(texture, revision);
  }

  return {
    slot,
    textureId,
  };
}

function extractTexture(texture: THREE.Texture, id: number, revision: number): TextureAsset {
  const source = texture.source;
  const data = source.data as { width?: number; height?: number; currentSrc?: string; src?: string } | undefined;
  return {
    id,
    revision,
    width: data?.width ?? 0,
    height: data?.height ?? 0,
    flipY: texture.flipY,
    format: texture.format.toString(),
    colorSpace: texture.colorSpace,
    wrapS: texture.wrapS,
    wrapT: texture.wrapT,
    generateMipmaps: texture.generateMipmaps,
    source: data?.currentSrc ?? data?.src,
  };
}

function classifyMaterial(material: THREE.Material): MaterialAsset["kind"] {
  if (
    material instanceof THREE.MeshBasicMaterial ||
    material instanceof THREE.LineBasicMaterial ||
    (material as THREE.Material & { isMeshBasicNodeMaterial?: boolean }).isMeshBasicNodeMaterial === true ||
    material.type === "MeshBasicNodeMaterial"
  ) {
    return "unlit";
  }
  if (
    material instanceof THREE.MeshLambertMaterial ||
    material instanceof THREE.MeshStandardMaterial ||
    material instanceof THREE.MeshPhysicalMaterial ||
    (material as THREE.Material & {
      isMeshLambertNodeMaterial?: boolean;
      isMeshStandardNodeMaterial?: boolean;
      isMeshPhysicalNodeMaterial?: boolean;
    }).isMeshLambertNodeMaterial === true ||
    (material as THREE.Material & {
      isMeshLambertNodeMaterial?: boolean;
      isMeshStandardNodeMaterial?: boolean;
      isMeshPhysicalNodeMaterial?: boolean;
    }).isMeshStandardNodeMaterial === true ||
    (material as THREE.Material & {
      isMeshLambertNodeMaterial?: boolean;
      isMeshStandardNodeMaterial?: boolean;
      isMeshPhysicalNodeMaterial?: boolean;
    }).isMeshPhysicalNodeMaterial === true ||
    material.type === "MeshLambertNodeMaterial" ||
    material.type === "MeshStandardNodeMaterial" ||
    material.type === "MeshPhysicalNodeMaterial"
  ) {
    return "standard";
  }
  return "custom";
}

function resolveMaterialBaseColor(
  material: THREE.Material,
  typedMaterial: THREE.Material & {
    color?: THREE.Color | number;
    colorNode?: {
      isConstNode?: boolean;
      value?: unknown;
    } | null;
  },
  alpha: number,
): [number, number, number, number] {
  const colorNodeValue = tryReadConstColorNodeValue(typedMaterial.colorNode);
  if (colorNodeValue) {
    return [colorNodeValue[0], colorNodeValue[1], colorNodeValue[2], colorNodeValue[3] * alpha];
  }
  return colorToTuple(typedMaterial.color, alpha);
}

function tryReadConstColorNodeValue(
  colorNode: { isConstNode?: boolean; value?: unknown } | null | undefined,
): [number, number, number, number] | null {
  return readConstColorNodeValue(colorNode, new Set<object>());
}

function readConstColorNodeValue(
  node: unknown,
  visited: Set<object>,
): [number, number, number, number] | null {
  if (node === null || node === undefined || typeof node !== "object") {
    return null;
  }

  if (visited.has(node)) {
    return null;
  }
  visited.add(node);

  const typedNode = node as {
    isConstNode?: boolean;
    value?: unknown;
    node?: unknown;
    inputNode?: unknown;
    valueNode?: unknown;
  };

  if (typedNode.isConstNode) {
    return colorValueToTuple(typedNode.value);
  }

  return (
    readConstColorNodeValue(typedNode.node, visited) ??
    readConstColorNodeValue(typedNode.inputNode, visited) ??
    readConstColorNodeValue(typedNode.valueNode, visited)
  );
}

/**
 * Three stores colors in its **working** space, which is linear-sRGB whenever
 * `ColorManagement` is enabled. Reading `.r/.g/.b` off a `THREE.Color` therefore
 * yields linear light, not the authored value: `new THREE.Color(0xffc300)`
 * reads back as `(1.0, 0.545, 0.0)`.
 *
 * The IR declares colors as sRGB-encoded (see `MaterialAsset.baseColor`), so a
 * backend can write them to an ordinary non-sRGB framebuffer directly. Convert
 * at this boundary rather than in each backend, so every consumer agrees.
 *
 * `getRGB` converts out of whatever the working space currently is, so this is
 * also correct — a no-op — when `ColorManagement` is disabled and the color is
 * already sRGB. Do not substitute a bare `pow(c, 1/2.2)`, which would
 * double-encode in that case.
 */
const workingToSrgb = { r: 0, g: 0, b: 0 };

function srgbTriplet(color: THREE.Color): [number, number, number] {
  color.getRGB(workingToSrgb, THREE.SRGBColorSpace);
  return [workingToSrgb.r, workingToSrgb.g, workingToSrgb.b];
}

function colorValueToTuple(
  value: unknown,
): [number, number, number, number] | null {
  if (value instanceof THREE.Color) {
    const [r, g, b] = srgbTriplet(value);
    return [r, g, b, 1];
  }

  if (
    typeof value === "object" &&
    value !== null &&
    "x" in value &&
    "y" in value &&
    "z" in value
  ) {
    const vector = value as { x: number; y: number; z: number; w?: number };
    return [vector.x, vector.y, vector.z, vector.w ?? 1];
  }

  return null;
}

function colorToTuple(
  color: THREE.Color | number | undefined,
  alpha: number,
): [number, number, number, number] {
  const [r, g, b] = colorToTriplet(color);
  return [r, g, b, alpha];
}

function colorToTriplet(
  color: THREE.Color | number | undefined,
): [number, number, number] {
  if (typeof color === "number") {
    return srgbTriplet(new THREE.Color(color));
  }

  if (color !== undefined) {
    return srgbTriplet(color);
  }

  return [1, 1, 1];
}

function sideToCullMode(side: number): MaterialAsset["state"]["cullMode"] {
  if (side === THREE.DoubleSide) return "none";
  if (side === THREE.BackSide) return "front";
  return "back";
}

function blendingToBlendMode(blending: number): MaterialAsset["state"]["blendMode"] {
  if (blending === THREE.AdditiveBlending) return "add";
  if (blending === THREE.MultiplyBlending) return "multiply";
  if (blending === THREE.NormalBlending) return "alpha";
  return "opaque";
}
