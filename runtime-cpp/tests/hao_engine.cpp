#include "hao2d/hao_engine.hpp"
#include <fstream>
std::string readFile(const char *name) {
  std::ifstream in(name);
  return {std::istreambuf_iterator<char>(in), {}};
}
int main() {
  hao2d::Player p(readFile("tests/sample_ske.json"),
                  readFile("tests/sample_atlas.json"));
  p.play("idle");
  hao2d::HaoGeometry geometry(p.draws().front());
  p.advance(.25);
  const auto &draw = p.draws().front();
  geometry.update(draw);
  if (geometry.geometry->getAttribute("position")->floatArray.at(0) !=
      draw.vertices.front().x)
    return 1;
  auto resized = draw;
  resized.vertices.push_back({4, 5, .2f, .3f});
  resized.indices = {0, 1, 4};
  auto oldPositions = geometry.geometry->getAttribute("position");
  auto oldUv = geometry.geometry->getAttribute("uv");
  auto oldIndex = geometry.geometry->index;
  geometry.update(resized);
  if (geometry.geometry->getAttribute("position") != oldPositions ||
      geometry.geometry->getAttribute("uv") != oldUv ||
      geometry.geometry->index != oldIndex)
    return 4;
  if (geometry.geometry->getAttribute("position")->floatArray.size() !=
      3 * resized.vertices.size())
    return 2;
  if (geometry.geometry->getAttribute("uv")->floatArray.back() != .3f)
    return 3;
  if (geometry.geometry->index->uint32Array != resized.indices)
    return 4;

  const std::string vatJson = R"JSON({
    "format": "hao2d-vat",
    "version": 1,
    "armatureName": "hero",
    "skin": "default",
    "ppu": 100,
    "sampleFps": 30,
    "vertexCount": 3,
    "totalFrames": 4,
    "positionTexture": "hero_vat_pos.png",
    "colorTexture": null,
    "bounds": { "minX": -10, "maxX": 10, "minY": -10, "maxY": 10 },
    "textures": ["hero.png"],
    "mesh": {
      "vertexCount": 3,
      "uvs": [0, 0, 1, 0, 0, 1],
      "basePositions": [-1, 0, 1, 0, 0, 1],
      "submeshes": [{ "materialIndex": 0, "blendMode": 0, "indices": [0, 1, 2] }]
    },
    "clips": [{ "name": "idle", "startFrame": 0, "frameCount": 4, "duration": 0.3, "fps": 10 }]
  })JSON";
  const auto vat = hao2d::VatAsset::parse(vatJson);
  hao2d::VatBatch batch(vat, 2);
  batch.play(0, "idle", true, 0.1);
  batch.play(1, "idle", true, 0.2);
  hao2d::HaoVatGeometry vatGeo(vat, batch);
  if (vatGeo.submeshes.size() != 1)
    return 5;
  auto animAttr = vatGeo.submeshes[0]->getAttribute("aInstanceAnim");
  if (!animAttr || animAttr->divisor != 1 || animAttr->floatArray.size() != 8)
    return 6;
  batch.advance(0.1);
  vatGeo.update(batch);
  if (animAttr->floatArray != batch.animParams())
    return 7;
  auto tex = std::make_shared<hao::three::Texture>();
  hao2d::configureVatTexture(*tex);
  if (tex->flipY || tex->generateMipmaps ||
      tex->minFilter != hao::three::NearestFilter)
    return 8;
  auto mat = hao2d::createHaoVatMaterial(vat, tex, tex);
  if (!mat || mat->vertexShader.empty() || mat->fragmentShader.empty())
    return 9;
  return 0;
}
