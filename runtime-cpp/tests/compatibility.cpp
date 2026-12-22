#include "hao2d/player.hpp"
#include "../third_party/json.hpp"
#include <fstream>
#include <iostream>

using Json = nlohmann::json;
Json load(const char *path) {
  std::ifstream input(path);
  return Json::parse(input);
}
int main() {
  auto skeleton = load("sample_ske.json");
  auto atlas = load("sample_atlas.json");
  auto &animation = skeleton["animations"][0];
  auto name = animation["name"].get<std::string>();
  animation["duration"] = 9;
  animation["bones"] = Json::array();
  animation["slots"] = Json::array({{{"slotIndex", 0}, {"visible", Json::array({
      {{"time", 0}, {"value", 0}}, {{"time", .5}, {"value", 1}}})}}});
  animation["events"] = Json::array({{{"time", .25}, {"name", "hit"},
      {"stringParam", "metal"}, {"intParam", 3}, {"floatParam", .5}}});
  animation["deforms"] = Json::array();
  animation["drawOrder"] = Json::array();
  auto slot = skeleton["slots"][0]["name"].get<std::string>();
  hao2d::Player player(skeleton.dump(), atlas.dump());
  player.play(name);
  for (const auto &draw : player.draws()) if (draw.slot == slot) return 1;
  if (player.duration() != .5) return 2;
  player.advance(.3);
  auto events = player.takeEventFrames();
  if (events.size() != 1 || events[0].stringParam != "metal" || events[0].intParam != 3 ||
      events[0].floatParam != .5) return 3;
  auto &attachment = skeleton["skins"][0]["slots"][0]["attachments"][0];
  attachment["type"] = 5;
  attachment["subArmature"] = "missing";
  try {
    hao2d::Player missing(skeleton.dump(), atlas.dump());
  } catch (const std::exception &error) {
    std::cerr << error.what() << '\n';
    return 4;
  }
}
