#pragma once
#include "player.hpp"
#include "vat.hpp"
#include <hao/three/BufferGeometry.hpp>
#include <hao/three/Materials.hpp>
#include <hao/three/TexturesAndTargets.hpp>
#include <memory>
#include <vector>

namespace hao2d {
// Cache by Draw::id within one player. Submit in the order returned by draws().
class HaoGeometry {
  using Attribute = hao::three::BufferAttribute;
  std::shared_ptr<Attribute> positions;

public:
  std::shared_ptr<hao::three::BufferGeometry> geometry =
      std::make_shared<hao::three::BufferGeometry>();
  explicit HaoGeometry(const Draw &draw) { update(draw); }
  void update(const Draw &d) {
    if (!positions) {
      positions = std::make_shared<Attribute>(std::vector<float>{}, 3);
      geometry->setAttribute("position", positions);
    }
    positions->floatArray.resize(3 * d.vertices.size());
    auto uv = geometry->getAttribute("uv");
    if (!uv) {
      uv = std::make_shared<Attribute>(std::vector<float>{}, 2);
      geometry->setAttribute("uv", uv);
    }
    const auto oldUvSize = uv->floatArray.size();
    uv->floatArray.resize(2 * d.vertices.size());
    bool uvChanged = oldUvSize != uv->floatArray.size();
    for (size_t n = 0; n < d.vertices.size(); ++n) {
      const auto &v = d.vertices[n];
      if (uv->floatArray[2 * n] != v.u || uv->floatArray[2 * n + 1] != v.v) {
        uv->floatArray[2 * n] = v.u;
        uv->floatArray[2 * n + 1] = v.v;
        uvChanged = true;
      }
    }
    if (uvChanged)
      uv->markNeedsUpdate();
    if (!geometry->index ||
        geometry->index->dataType != hao::three::AttributeDataType::Uint32)
      geometry->setIndex(std::make_shared<Attribute>(d.indices));
    else if (geometry->index->uint32Array != d.indices) {
      geometry->index->uint32Array = d.indices;
      geometry->index->markNeedsUpdate();
    }
    size_t i = 0;
    for (auto v : d.vertices) {
      positions->floatArray.at(i++) = v.x;
      positions->floatArray.at(i++) = v.y;
      ++i;
    }
    positions->markNeedsUpdate();
    geometry->hasBoundingSphere = geometry->hasBoundingBox = false;
  }
};

// Configure a VAT position/color texture with exact point-sampled linear flags.
inline void configureVatTexture(hao::three::Texture &tex) {
  tex.flipY = false;
  tex.generateMipmaps = false;
  tex.minFilter = hao::three::NearestFilter;
  tex.magFilter = hao::three::NearestFilter;
  tex.wrapS = hao::three::ClampToEdgeWrapping;
  tex.wrapT = hao::three::ClampToEdgeWrapping;
  tex.colorSpace = hao::three::kNoColorSpace;
  tex.markNeedsUpdate();
}

// Static vertex buffers + shared per-instance animation attribute for VAT InstancedMesh.
class HaoVatGeometry {
  using Attribute = hao::three::BufferAttribute;

public:
  std::shared_ptr<Attribute> positions;
  std::shared_ptr<Attribute> uvs;
  std::shared_ptr<Attribute> vertexIds;
  std::shared_ptr<Attribute> instanceAnim;
  std::vector<std::shared_ptr<hao::three::BufferGeometry>> submeshes;

  HaoVatGeometry(const VatAsset &asset, const VatBatch &batch) {
    const size_t vc = asset.vertexCount;
    std::vector<float> posData(vc * 3, 0.0f);
    if (asset.basePositions.size() == vc * 2) {
      for (size_t i = 0; i < vc; ++i) {
        posData[i * 3] = asset.basePositions[i * 2];
        posData[i * 3 + 1] = asset.basePositions[i * 2 + 1];
      }
    }
    std::vector<float> idData(vc, 0.0f);
    for (size_t i = 0; i < vc; ++i)
      idData[i] = float(i);

    positions = std::make_shared<Attribute>(std::move(posData), 3);
    uvs = std::make_shared<Attribute>(asset.uvs, 2);
    vertexIds = std::make_shared<Attribute>(std::move(idData), 1);
    instanceAnim = std::make_shared<Attribute>(batch.animParams(), 4);
    instanceAnim->divisor = 1;

    submeshes.reserve(asset.submeshes.size());
    for (const auto &sm : asset.submeshes) {
      auto geo = std::make_shared<hao::three::BufferGeometry>();
      geo->setAttribute("position", positions);
      geo->setAttribute("uv", uvs);
      geo->setAttribute("aVertexId", vertexIds);
      geo->setAttribute("aInstanceAnim", instanceAnim);
      geo->setIndex(std::make_shared<Attribute>(sm.indices));
      submeshes.push_back(std::move(geo));
    }
  }

  void update(const VatBatch &batch) {
    instanceAnim->floatArray = batch.animParams();
    instanceAnim->markNeedsUpdate();
  }
};

// Creates a GPU-instanced VAT ShaderMaterial for HaoEngineCpp's WebGLRenderer.
inline std::shared_ptr<hao::three::ShaderMaterial> createHaoVatMaterial(
    const VatAsset &asset, std::shared_ptr<hao::three::Texture> mainTex,
    std::shared_ptr<hao::three::Texture> vatPosTex,
    std::shared_ptr<hao::three::Texture> vatColorTex = nullptr,
    int blendMode = 0, bool encodeSrgb = true) {
  auto mat = std::make_shared<hao::three::ShaderMaterial>();
  mat->transparent = true;
  mat->depthTest = false;
  mat->depthWrite = false;
  mat->side = hao::three::DoubleSide;
  mat->toneMapped = false;
  mat->blending = blendMode == 1   ? hao::three::AdditiveBlending
                  : blendMode == 2 ? hao::three::MultiplyBlending
                  : blendMode == 3 ? hao::three::CustomBlending
                                   : hao::three::NormalBlending;
  if (blendMode == 3) {
    mat->blendSrc = hao::three::OneFactor;
    mat->blendDst = hao::three::OneMinusSrcColorFactor;
  }

  if (vatColorTex)
    mat->defines["USE_VAT_COLOR"] = "1";
  if (encodeSrgb)
    mat->defines["ENCODE_SRGB"] = "1";
  if (blendMode == 2)
    mat->defines["MULTIPLY_ALPHA"] = "1";

  mat->uniforms["uMainTex"] = std::move(mainTex);
  mat->uniforms["uVatPosTex"] = std::move(vatPosTex);
  if (vatColorTex)
    mat->uniforms["uVatColorTex"] = std::move(vatColorTex);
  mat->uniforms["uBoundsMin"] =
      hao::math::Vec2{asset.bounds.minX, asset.bounds.minY};
  mat->uniforms["uBoundsMax"] =
      hao::math::Vec2{asset.bounds.maxX, asset.bounds.maxY};

  mat->vertexShader = R"GLSL(
in float aVertexId;
in vec4 aInstanceAnim;
in vec4 instanceMatrix0;
in vec4 instanceMatrix1;
in vec4 instanceMatrix2;
in vec4 instanceMatrix3;

uniform sampler2D uVatPosTex;
#ifdef USE_VAT_COLOR
uniform sampler2D uVatColorTex;
#endif
uniform vec2 uBoundsMin;
uniform vec2 uBoundsMax;

out vec2 vUv;
out vec4 vColor;

vec2 decodeVatPos(int vertexId, int frameRow) {
  vec4 enc = texelFetch(uVatPosTex, ivec2(vertexId, frameRow), 0);
  float nx = (enc.r * 65280.0 + enc.g * 255.0) / 65535.0;
  float ny = (enc.b * 65280.0 + enc.a * 255.0) / 65535.0;
  return mix(uBoundsMin, uBoundsMax, vec2(nx, ny));
}

void main() {
  int vid = int(aVertexId + 0.5);
  int startFrame = int(aInstanceAnim.x + 0.5);
  int maxFrame = max(0, int(aInstanceAnim.y + 0.5) - 1);
  float localFrame = clamp(aInstanceAnim.z, 0.0, float(maxFrame));

  int f0 = int(floor(localFrame));
  int f1 = min(f0 + 1, maxFrame);
  float frac = localFrame - float(f0);

  vec2 p0 = decodeVatPos(vid, startFrame + f0);
  vec2 p1 = decodeVatPos(vid, startFrame + f1);
  vec2 pos = mix(p0, p1, frac);

  vec4 col = vec4(1.0, 1.0, 1.0, aInstanceAnim.w);
#ifdef USE_VAT_COLOR
  vec4 c0 = texelFetch(uVatColorTex, ivec2(vid, startFrame + f0), 0);
  vec4 c1 = texelFetch(uVatColorTex, ivec2(vid, startFrame + f1), 0);
  vec4 vc = mix(c0, c1, frac);
  col.rgb *= vc.rgb;
  col.a *= vc.a;
#endif

  vUv = uv;
  vColor = col;
  mat4 instMat = mat4(instanceMatrix0, instanceMatrix1, instanceMatrix2, instanceMatrix3);
  gl_Position = projectionMatrix * viewMatrix * modelMatrix * instMat * vec4(pos, 0.0, 1.0);
}
)GLSL";

  mat->fragmentShader = R"GLSL(
uniform sampler2D uMainTex;
in vec2 vUv;
in vec4 vColor;
out vec4 fragColor;

vec3 linearToSrgbVat(vec3 c) {
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}

void main() {
  vec4 tex = texture(uMainTex, vUv);
  vec4 col = tex * vColor;
  if (col.a <= 0.001) discard;
#ifdef ENCODE_SRGB
  col.rgb = linearToSrgbVat(clamp(col.rgb, 0.0, 1.0));
#endif
#ifdef MULTIPLY_ALPHA
  col.rgb = mix(vec3(1.0), col.rgb, col.a);
#endif
  fragColor = col;
}
)GLSL";

  return mat;
}

} // namespace hao2d
