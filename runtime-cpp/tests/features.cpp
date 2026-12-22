#include "../third_party/json.hpp"
#include "hao2d/player.hpp"
#include <cmath>
#include <fstream>
#include <iostream>
using J = nlohmann::json;
J read(const char *p) {
  std::ifstream f(p);
  return J::parse(f);
}
int main() {
  auto sk = read("sample_ske.json"), at = read("sample_atlas.json");
  auto &slots = sk["skins"][0]["slots"];
  auto slotName = slots[0]["slotName"];
  auto &anim = sk["animations"][0];
  anim["slots"] = J::array(
      {{{"slotIndex", 0},
        {"displayIndex",
         J::array(
             {{{"time", 0}, {"value", -1}, {"easing", 1}, {"curve", nullptr}},
              {{"time", 0.5},
               {"value", 0},
               {"easing", 1},
               {"curve", nullptr}}})},
        {"displayAttachment", J::array()},
        {"color", J::array()}}});
  hao2d::Player p(sk.dump(), at.dump());
  auto count = p.draws().size();
  p.play("idle");
  p.seek(0);
  if (p.draws().size() != count - 1)
    return 1;
  p.seek(.6);
  if (p.draws().size() != count)
    return 2;
  auto original = sk;
  sk["constraints"] = J::array({{{"type", "ik"},
                                 {"enabled", true},
                                 {"order", 0},
                                 {"boneIndices", J::array({1})},
                                 {"targetBoneIndex", 2},
                                 {"mix", 1.0}}});
  sk["runtimeIK"] = true;
  hao2d::Player ik(sk.dump(), at.dump());
  ik.play("idle");
  ik.seek(.25);
  sk = original;
  auto &nested = sk["skins"][0]["slots"][0]["attachments"][0];
  nested["type"] = 5;
  nested["subArmature"] = "child";
  nested["subAnimation"] = "idle";
  hao2d::Player parent(sk.dump(), at.dump(), [&](const std::string &name) {
    return name == "child" ? original.dump() : std::string{};
  });
  parent.play("idle");
  parent.seek(.6);
  if (parent.draws().size() <= count)
    return 3;
  sk = original;
  auto &mask = sk["skins"][0]["slots"][0]["attachments"][0];
  mask["type"] = 4;
  mask["vertices"] = J::array({-10, -10, 10, -10, 10, 10, -10, 10});
  mask["clipEndSlot"] = "";
  hao2d::Player clipped(sk.dump(), at.dump());
  clipped.play("idle");
  clipped.seek(.6);
  if (clipped.draws().size() != count - 1)
    return 4;
  for (const auto &draw : clipped.draws()) {
    if (draw.slot == slotName.get<std::string>() || draw.indices.empty())
      return 5;
    for (auto index : draw.indices)
      if (index >= draw.vertices.size())
        return 6;
  }
  sk = original;
  const auto &mesh = sk["skins"][0]["slots"][2]["attachments"][0];
  sk["animations"][0]["deforms"] =
      J::array({{{"slotIndex", 2},
                 {"attachmentName", mesh.at("name")},
                 {"frames", J::array({{{"time", .5},
                                       {"vertexOffset", 0},
                                       {"offsets", J::array({.25, .1})}}})}}});
  hao2d::Player deformed(sk.dump(), at.dump());
  deformed.play("idle");
  p.seek(.6);
  deformed.seek(.6);
  const auto &rest = p.draws().at(2).vertices.front();
  const auto &moved = deformed.draws().at(2).vertices.front();
  if (std::hypot(rest.x - moved.x, rest.y - moved.y) < .01)
    return 7;
  p.seek(.2);
  deformed.seek(.2);
  const auto &before = p.draws().at(1).vertices.front();
  const auto &rewound = deformed.draws().at(1).vertices.front();
  if (std::hypot(before.x - rewound.x, before.y - rewound.y) > .001)
    return 8;
  return 0;
}
