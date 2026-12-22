#include "hao2d/player.hpp"
#include <cmath>
#include <fstream>
#include <iostream>
std::string read(const char *file) {
  std::ifstream in(file);
  return {std::istreambuf_iterator<char>(in), {}};
}
int main() {
  hao2d::Player p(read("sample_ske.json"), read("sample_atlas.json"));
  p.play("idle");
  p.advance(1.75);
  if (p.time() != .25 || p.draws().size() != 6)
    return 1;
  std::ifstream ref("positions.txt");
  int i = 0;
  for (auto &d : p.draws()) {
    if (d.image != "hero.png")
      return 2;
    for (auto v : d.vertices)
      for (float x : {v.x, v.y}) {
        double expected;
        if (!(ref >> expected) || !(std::abs(expected - x) < .001)) {
          std::cerr << i << " expected " << expected << " got " << x << "\n";
          return 3;
        }
        ++i;
      }
  }
  if (i != 52)
    return 4;
  const auto *vertices = p.draws().at(2).vertices.data();
  const auto *indices = p.draws().at(2).indices.data();
  p.advance(1. / 60);
  if (vertices != p.draws().at(2).vertices.data() ||
      indices != p.draws().at(2).indices.data())
    return 7;
  p.play("idle", false);
  p.advance(5);
  if (p.time() != 1.5)
    return 5;
  try {
    p.play("missing");
    return 6;
  } catch (const std::invalid_argument &) {
  }
}
