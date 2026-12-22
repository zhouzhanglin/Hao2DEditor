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
  return geometry.geometry->index->uint32Array != resized.indices;
}
