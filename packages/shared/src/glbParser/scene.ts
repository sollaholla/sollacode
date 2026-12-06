import {
  computePrimitiveWorldBounds,
  expandTopologyIndices,
  generateNormals,
  readAccessorAsFloat32,
  readIndicesAsUint32,
} from "./geometry.ts";
import { defaultMaterial } from "./materials.ts";
import { mat3NormalFromMat4, mat4FromNode, mat4Identity, mat4Multiply } from "./math.ts";
import {
  GlbParseError,
  MAX_NODES,
  MAX_TOTAL_VERTICES,
  type GlbImage,
  type GlbMaterial,
  type GlbPrimitive,
  type ParsedGlbScene,
  type RawGltfJson,
} from "./types.ts";

export function buildParsedGlbScene(input: {
  readonly byteLength: number;
  readonly gltf: RawGltfJson;
  readonly buffers: ReadonlyArray<Uint8Array>;
  readonly images: ReadonlyArray<GlbImage>;
  readonly parsedMaterials: GlbMaterial[];
}): ParsedGlbScene {
  const { byteLength, gltf, buffers, images, parsedMaterials } = input;
  const bufferViews = gltf.bufferViews ?? [];
  const accessors = gltf.accessors ?? [];
  const rawTextures = gltf.textures ?? [];
  const nodes = gltf.nodes ?? [];
  const meshes = gltf.meshes ?? [];

  let fallbackMaterialIndex: number | null = null;
  const ensureFallbackMaterial = (): number => {
    if (fallbackMaterialIndex === null) {
      fallbackMaterialIndex = parsedMaterials.length;
      parsedMaterials.push(defaultMaterial());
    }
    return fallbackMaterialIndex;
  };

  // Traverse scene graph to collect world transforms for every rendered mesh node.
  const primitives: GlbPrimitive[] = [];
  let totalVertices = 0;
  let totalTriangles = 0;
  let visitedNodes = 0;
  const renderedMeshIndices = new Set<number>();

  let sceneMinX = Number.POSITIVE_INFINITY;
  let sceneMinY = Number.POSITIVE_INFINITY;
  let sceneMinZ = Number.POSITIVE_INFINITY;
  let sceneMaxX = Number.NEGATIVE_INFINITY;
  let sceneMaxY = Number.NEGATIVE_INFINITY;
  let sceneMaxZ = Number.NEGATIVE_INFINITY;

  const addMeshPrimitives = (meshIndex: number, worldMatrix: Float32Array) => {
    const mesh = meshes[meshIndex];
    if (!mesh?.primitives || mesh.primitives.length === 0) return;
    renderedMeshIndices.add(meshIndex);
    const { normalMatrix, determinant } = mat3NormalFromMat4(worldMatrix);
    const invertedWinding = determinant < 0;

    for (const prim of mesh.primitives) {
      if (prim.extensions && "KHR_draco_mesh_compression" in prim.extensions) {
        throw new GlbParseError(
          "unsupported_extension",
          "This GLB uses KHR_draco_mesh_compression, which isn't supported by the lightweight built-in viewer yet.",
          "KHR_draco_mesh_compression",
        );
      }
      const posIdx = prim.attributes?.POSITION;
      if (posIdx === undefined) continue;
      const posAccessor = accessors[posIdx];
      if (!posAccessor || posAccessor.type !== "VEC3") continue;

      const positions = readAccessorAsFloat32(posAccessor, buffers, bufferViews);
      const vertexCount = Math.floor(positions.length / 3);
      if (vertexCount === 0) continue;

      totalVertices += vertexCount;
      if (totalVertices > MAX_TOTAL_VERTICES) {
        throw new GlbParseError(
          "out_of_bounds",
          "This GLB exceeds the maximum supported vertex budget for lightweight preview.",
        );
      }

      let rawIndices: Uint32Array | null = null;
      if (prim.indices !== undefined) {
        const idxAccessor = accessors[prim.indices];
        if (idxAccessor) {
          rawIndices = readIndicesAsUint32(idxAccessor, buffers, bufferViews);
          for (let i = 0; i < rawIndices.length; i += 1) {
            if (rawIndices[i]! >= vertexCount) {
              throw new GlbParseError(
                "out_of_bounds",
                `Mesh vertex index ${rawIndices[i]} exceeds vertex count ${vertexCount}.`,
              );
            }
          }
        }
      }
      const { mode, indices } = expandTopologyIndices(prim.mode ?? 4, rawIndices, vertexCount);

      let normals: Float32Array;
      const normIdx = prim.attributes?.NORMAL;
      if (normIdx !== undefined && accessors[normIdx]?.type === "VEC3") {
        normals = readAccessorAsFloat32(accessors[normIdx]!, buffers, bufferViews);
      } else if (mode === "triangles") {
        normals = generateNormals(positions, indices);
      } else {
        normals = new Float32Array(vertexCount * 3);
        for (let v = 0; v < vertexCount; v += 1) {
          normals[v * 3 + 1] = 1;
        }
      }

      const materialIndex =
        prim.material !== undefined && prim.material >= 0 && prim.material < parsedMaterials.length
          ? prim.material
          : ensureFallbackMaterial();
      const primMaterial = parsedMaterials[materialIndex];
      const preferredTexCoord =
        primMaterial?.baseColorTexture?.texCoord ??
        primMaterial?.metallicRoughnessTexture?.texCoord ??
        primMaterial?.normalTexture?.texCoord ??
        0;

      let uvs: Float32Array | null = null;
      const preferredUvAttr = `TEXCOORD_${preferredTexCoord}`;
      const uvIdx = prim.attributes?.[preferredUvAttr] ?? prim.attributes?.TEXCOORD_0;
      if (uvIdx !== undefined && accessors[uvIdx]?.type === "VEC2") {
        uvs = readAccessorAsFloat32(accessors[uvIdx]!, buffers, bufferViews);
      }

      let colors: Float32Array | null = null;
      const colorIdx = prim.attributes?.COLOR_0;
      if (colorIdx !== undefined) {
        const colorAccessor = accessors[colorIdx];
        if (colorAccessor?.type === "VEC4") {
          colors = readAccessorAsFloat32(colorAccessor, buffers, bufferViews);
        } else if (colorAccessor?.type === "VEC3") {
          const rgb = readAccessorAsFloat32(colorAccessor, buffers, bufferViews);
          const rgba = new Float32Array(vertexCount * 4);
          for (let v = 0; v < vertexCount; v += 1) {
            rgba[v * 4] = rgb[v * 3] ?? 1;
            rgba[v * 4 + 1] = rgb[v * 3 + 1] ?? 1;
            rgba[v * 4 + 2] = rgb[v * 3 + 2] ?? 1;
            rgba[v * 4 + 3] = 1;
          }
          colors = rgba;
        }
      }

      // Compute world-space bounds for accurate framing & alpha depth sorting.
      const { hasFiniteBounds, boundsMin, boundsMax } = computePrimitiveWorldBounds(
        positions,
        vertexCount,
        worldMatrix,
      );
      if (hasFiniteBounds) {
        if (boundsMin[0] < sceneMinX) sceneMinX = boundsMin[0];
        if (boundsMin[1] < sceneMinY) sceneMinY = boundsMin[1];
        if (boundsMin[2] < sceneMinZ) sceneMinZ = boundsMin[2];
        if (boundsMax[0] > sceneMaxX) sceneMaxX = boundsMax[0];
        if (boundsMax[1] > sceneMaxY) sceneMaxY = boundsMax[1];
        if (boundsMax[2] > sceneMaxZ) sceneMaxZ = boundsMax[2];
      }

      if (mode === "triangles") {
        const count = indices ? indices.length : vertexCount;
        totalTriangles += Math.floor(count / 3);
      }

      primitives.push({
        mode,
        positions,
        normals,
        uvs,
        colors,
        indices,
        materialIndex,
        worldMatrix,
        normalMatrix,
        invertedWinding,
        boundsMin,
        boundsMax,
      });
    }
  };

  const visitNode = (nodeIndex: number, parentWorld: Float32Array, ancestors: Set<number>) => {
    if (nodeIndex < 0 || nodeIndex >= nodes.length || ancestors.has(nodeIndex)) return;
    visitedNodes += 1;
    if (visitedNodes > MAX_NODES) {
      throw new GlbParseError(
        "out_of_bounds",
        "Scene graph exceeds the maximum supported node count.",
      );
    }
    const node = nodes[nodeIndex]!;
    const worldMatrix = mat4Multiply(parentWorld, mat4FromNode(node));

    if (node.mesh !== undefined) {
      addMeshPrimitives(node.mesh, worldMatrix);
    }

    if (node.children && node.children.length > 0) {
      ancestors.add(nodeIndex);
      for (const childIndex of node.children) {
        visitNode(childIndex, worldMatrix, ancestors);
      }
      ancestors.delete(nodeIndex);
    }
  };

  const identity = mat4Identity();
  const rootScene = gltf.scenes?.[gltf.scene ?? 0] ?? gltf.scenes?.[0];
  if (rootScene?.nodes && rootScene.nodes.length > 0) {
    const ancestors = new Set<number>();
    for (const rootNodeIndex of rootScene.nodes) {
      visitNode(rootNodeIndex, identity, ancestors);
    }
  } else if (nodes.length > 0) {
    // Fallback for glTF files without a `scenes` array: walk root nodes directly.
    const childSet = new Set<number>();
    for (const node of nodes) {
      for (const child of node.children ?? []) childSet.add(child);
    }
    const ancestors = new Set<number>();
    for (let i = 0; i < nodes.length; i += 1) {
      if (!childSet.has(i)) visitNode(i, identity, ancestors);
    }
  } else if (meshes.length > 0) {
    // Fallback for minimal glTF files with only top-level `meshes` and no `scenes`/`nodes`.
    for (let i = 0; i < meshes.length; i += 1) {
      addMeshPrimitives(i, identity);
    }
  }

  if (primitives.length === 0) {
    throw new GlbParseError("empty_scene", "This GLB file contains no renderable 3D geometry.");
  }

  if (!Number.isFinite(sceneMinX)) {
    sceneMinX = sceneMinY = sceneMinZ = -0.5;
    sceneMaxX = sceneMaxY = sceneMaxZ = 0.5;
  }

  const centerX = (sceneMinX + sceneMaxX) * 0.5;
  const centerY = (sceneMinY + sceneMaxY) * 0.5;
  const centerZ = (sceneMinZ + sceneMaxZ) * 0.5;
  const extentX = sceneMaxX - sceneMinX;
  const extentY = sceneMaxY - sceneMinY;
  const extentZ = sceneMaxZ - sceneMinZ;
  const radius = Math.max(Math.hypot(extentX, extentY, extentZ) * 0.5, 1e-4);

  return {
    primitives,
    materials: parsedMaterials,
    images,
    boundsMin: [sceneMinX, sceneMinY, sceneMinZ],
    boundsMax: [sceneMaxX, sceneMaxY, sceneMaxZ],
    center: [centerX, centerY, centerZ],
    radius,
    stats: {
      byteLength,
      meshCount: renderedMeshIndices.size,
      primitiveCount: primitives.length,
      triangleCount: totalTriangles,
      vertexCount: totalVertices,
      materialCount: gltf.materials?.length ?? 0,
      textureCount: rawTextures.length,
      animationCount: gltf.animations?.length ?? 0,
      generator: gltf.asset?.generator ?? null,
      extensionsUsed: gltf.extensionsUsed ?? [],
    },
  };
}
