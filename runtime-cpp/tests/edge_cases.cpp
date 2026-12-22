#include "../third_party/json.hpp"
#include "hao2d/player.hpp"

#include <cmath>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <type_traits>

namespace {
using Json = nlohmann::json;
using hao2d::Player;

Json read(const char *path) {
  std::ifstream file(path);
  return Json::parse(file);
}

void require(bool condition, const char *message) {
  if (!condition)
    throw std::runtime_error(message);
}

bool near(double a, double b) { return std::abs(a - b) < .002; }

Json rig() {
  auto sk = read("sample_ske.json");
  sk["bones"].erase(sk["bones"].begin() + 1, sk["bones"].end());
  auto &root = sk["bones"][0];
  root["localPosition"] = {0, 0};
  root["localScale"] = {1, 1};
  root["localShear"] = {0, 0};
  root["rotation"] = 0;
  sk["slots"].erase(sk["slots"].begin() + 2, sk["slots"].end());
  auto &skinSlots = sk["skins"][0]["slots"];
  skinSlots.erase(skinSlots.begin() + 2, skinSlots.end());
  for (auto &slot : sk["slots"]) {
    slot["boneIndex"] = 0;
    slot["color"] = {1, 1, 1, 1};
  }
  sk["animations"].erase(sk["animations"].begin() + 1, sk["animations"].end());
  auto &clip = sk["animations"][0];
  for (auto field : {"bones", "slots", "deforms", "events", "drawOrder"})
    clip[field] = Json::array();
  return sk;
}

Json &attach(Json &sk, int slot) {
  return sk["skins"][0]["slots"][slot]["attachments"][0];
}

void mesh(Json &attachment) {
  attachment["type"] = 1;
  attachment["vertices"] = {0, 0, 1, 0, 0, 1};
  attachment["uvs"] = {0, 0, 1, 0, 0, 1};
  attachment["triangles"] = {0, 1, 2};
  attachment["weights"] = Json::array();
  attachment["position"] = {0, 0};
  attachment["scale"] = {1, 1};
  attachment["rotation"] = 0;
}

void linkedMesh(const Json &atlas) {
  auto sk = rig();
  mesh(attach(sk, 0));
  auto overlay = sk["skins"][0]["slots"][0];
  auto &linked = overlay["attachments"][0];
  linked["type"] = 2;
  linked["vertices"] = Json::array();
  linked["uvs"] = {0, 0, 1, 0, 1, 1, 0, 1};
  linked["textureName"] = "";
  sk["skins"].push_back(
      {{"name", "outfit"}, {"slots", Json::array({overlay})}});
  Player player(sk.dump(), atlas.dump());
  require(player.setSkin("outfit"), "linked skin selection");
  const auto &draw = player.draws().front();
  require(draw.vertices.size() == 3 && draw.indices.size() == 3 &&
              draw.vertices.at(1).u == 1 && draw.image == "hero.png",
          "linked mesh parent data or atlas fallback");
}

void masks(Json atlas) {
  auto sk = rig();
  auto &a = attach(sk, 0);
  a["type"] = 4;
  a["vertices"] = {100, 100, 101, 100, 101, 101, 100, 101};
  a["clipEndSlot"] = sk["slots"][1]["name"];
  Player bounded(sk.dump(), atlas.dump());
  require(bounded.draws().size() == 1, "end slot must be outside mask scope");

  a["clipEndSlot"] = "";
  a["vertices"] = {0, 0, 0, 1, 1, 1, 1, 0, -1, 2};
  a["position"] = {0, 0};
  a["scale"] = {1, 1};
  a["rotation"] = 0;
  sk["animations"][0]["deforms"].push_back(
      {{"slotIndex", 0},
       {"attachmentName", a.at("name")},
       {"frames",
        Json::array(
            {{{"time", .25}, {"vertexOffset", 4}, {"offsets", {1, 0}}}})}});
  Player changing(sk.dump(), atlas.dump());
  changing.play("idle");
  changing.seek(.3);
  require(changing.draws().size() == 1 &&
              changing.draws().front().indices.size() == 6,
          "self-intersecting animated mask should leave the next draw intact");
  a["vertices"] = {0, 0, 0, 0, 0, 0};
  atlas["pages"] = Json::array();
  Player empty(sk.dump(), atlas.dump());
  require(empty.draws().empty(), "empty atlas with a collapsed mask");
}

Json key(double t, Json value, int easing = 0) {
  return {{"time", t},
          {"value", std::move(value)},
          {"easing", easing},
          {"curve", nullptr}};
}

void timelines(const Json &atlas) {
  auto sk = rig();
  auto &a = attach(sk, 0);
  mesh(a);
  const auto originalName = a.at("name").get<std::string>();
  a["name"] = "outfit/" + originalName;
  auto &clip = sk["animations"][0];
  clip["bones"].push_back(
      {{"boneIndex", 0}, {"rotate", Json::array({key(0, 0, 2), key(1, 0)})}});
  clip["slots"].push_back(
      {{"slotIndex", 0},
       {"color",
        Json::array({key(0, {{"r", 0.0}, {"g", 1}, {"b", 1}, {"a", 1}}, 2),
                     key(1, {{"r", 1.0}, {"g", 1}, {"b", 1}, {"a", 1}})})},
       {"displayIndex", Json::array({key(.5, 99)})},
       {"displayAttachment", Json::array({originalName})}});
  clip["drawOrder"].push_back({{"time", .5}, {"order", {1, 0}}});
  clip["deforms"].push_back(
      {{"slotIndex", 0},
       {"attachmentName", originalName},
       {"frames",
        Json::array(
            {{{"time", 0},
              {"easing", 2},
              {"curve", nullptr},
              {"vertexOffset", 0},
              {"offsets", Json::array()}},
             {{"time", .5}, {"vertexOffset", 1}, {"offsets", {2, 0}}},
             {{"time", 1.}, {"vertexOffset", 0}, {"offsets", {4, 0}}}})}});
  clip["events"].push_back({{"time", 0}, {"name", "start"}});
  Player p(sk.dump(), atlas.dump());
  p.play("idle");
  p.advance(.25);
  require(p.takeEvents() == std::vector<std::string>{"start"},
          "first cycle start");
  require(near(p.draws()[0].vertices[1].x, 200), "empty-to-nonempty FFD");
  const auto firstId = p.draws()[0].id;
  p.seek(std::nextafter(.5, 0.));
  require(p.draws().size() == 2 && p.draws()[1].id == firstId,
          "time tolerance for draw order and prefixed display lookup");
  require(near(p.draws()[1].vertices[1].x, 300),
          "time tolerance for deformation");
  p.seek(.75);
  require(near(p.draws()[1].vertices[0].x, 200) &&
              near(p.draws()[1].vertices[1].x, 200),
          "FFD offset alignment in vertex space");
  require(near(p.draws()[1].color[0], .75 * a.at("color").at(0).get<double>()),
          "color Bezier fallback");
  require(p.takeEvents().empty(), "seek should not dispatch events");
  p.advance(1.);
  require(p.takeEvents() == std::vector<std::string>{"start"},
          "loop start event");
}

void fadeAndNest(const Json &atlas) {
  auto sk = rig();
  mesh(attach(sk, 0));
  auto target = sk["bones"][0];
  target["localPosition"] = {2, 0};
  sk["bones"].push_back(target);
  sk["constraints"] = Json::array({{{"type", "transform"},
                                    {"boneIndices", {0}},
                                    {"targetBoneIndex", 1},
                                    {"mixX", .5},
                                    {"mixY", 0},
                                    {"mixRotate", 0},
                                    {"mixScaleX", 0},
                                    {"mixScaleY", 0}}});
  auto other = sk["animations"][0];
  other["name"] = "other";
  sk["animations"].push_back(other);
  Player p(sk.dump(), atlas.dump());
  p.play("idle");
  const auto expected = p.draws()[0].vertices[0].x;
  p.crossFade("other", .5);
  require(near(p.draws()[0].vertices[0].x, expected),
          "fade double applied constraint");

  auto child = rig();
  mesh(attach(child, 0));
  child["animations"][0]["duration"] = 2.25;
  child["animations"][0]["bones"].push_back(
      {{"boneIndex", 0},
       {"translate", Json::array({key(0, {{"x", 0}, {"y", 0}}),
                                  key(2.25, {{"x", 2.25}, {"y", 0}})})}});
  auto stepped = child["animations"][0];
  stepped["name"] = "stepped";
  stepped["bones"][0]["translate"] =
      Json::array({key(0, {{"x", 3}, {"y", 0}})});
  child["animations"].push_back(stepped);
  auto parent = rig();
  parent["animations"][0]["slots"].push_back(
      {{"slotIndex", 0},
       {"subArmature", Json::array({{{"time", .5},
                                     {"animation", "stepped"},
                                     {"offset", 0},
                                     {"speed", 1},
                                     {"playTimes", 1}}})}});
  auto &nest = attach(parent, 0);
  nest["type"] = 5;
  nest["subArmature"] = "child";
  nest["subAnimation"] = "idle";
  nest["position"] = {0, 0};
  nest["scale"] = {1, 1};
  nest["rotation"] = 0;
  Player nested(parent.dump(), atlas.dump(),
                [&](const std::string &) { return child.dump(); });
  nested.play("idle");
  nested.seek(std::nextafter(.5, 0.));
  require(near(nested.draws()[0].vertices[0].x, 300),
          "time tolerance for sub-armature keys");
  nested.play("idle");
  nested.advance(1.75);
  require(near(nested.draws()[0].vertices[0].x, 175),
          "nested clock over parent wrap");
  require(nested.draws()[1].slot == nested.draws()[2].slot &&
              nested.draws()[1].id != nested.draws()[2].id,
          "nested draws with identical slot names need distinct IDs");
  static_assert(std::is_nothrow_move_constructible_v<Player>);
  static_assert(std::is_nothrow_move_assignable_v<Player>);
  std::vector<Player> players;
  players.push_back(std::move(nested));
  require(near(players[0].draws()[0].vertices[0].x, 175), "player move");
}

void fadeChannels(const Json &atlas) {
  auto sk = rig();
  auto &a = attach(sk, 0);
  mesh(a);
  a["vertices"] = {1, 0, 0, 1, 0, 0};
  a["color"] = {1, 1, 1, 1};
  auto &clip = sk["animations"][0];
  clip["bones"] = Json::array({{{"boneIndex", 0},
      {"rotate", Json::array({key(0, 0)})}}});
  clip["slots"] = Json::array({{{"slotIndex", 0},
      {"color", Json::array({key(0, {{"r", 0}, {"g", 1}, {"b", 1}, {"a", 1}})})}}});
  auto target = clip;
  target["name"] = "turn";
  target["bones"][0]["rotate"][0]["value"] = 360;
  target["slots"][0]["color"][0]["value"]["r"] = 1;
  target["slots"].push_back({{"slotIndex", 1},
      {"displayIndex", Json::array({key(0, -1)})}});
  target["drawOrder"] = Json::array({{{"time", 0}, {"order", {1, 0}}}});
  sk["animations"].push_back(target);
  Player p(sk.dump(), atlas.dump());
  p.play("idle");
  p.crossFade("turn", 1);
  p.advance(.25);
  require(p.draws().size() == 2 && near(p.draws()[0].color[0], .25),
          "fade color and source discrete channels");
  p.advance(.25);
  require(p.draws().size() == 1 && near(p.draws()[0].vertices[0].x, -100) &&
              near(p.draws()[0].color[0], .5),
          "fade must preserve full rotation and blend colors");
  p.advance(.5);
  require(near(p.draws()[0].vertices[0].x, 100) &&
              near(p.draws()[0].color[0], 1), "fade completion");
}

void reverseNested(const Json &atlas) {
  auto child = rig();
  mesh(attach(child, 0));
  child["animations"][0]["duration"] = 2;
  child["animations"][0]["bones"] = Json::array({{{"boneIndex", 0},
      {"translate", Json::array({key(0, {{"x", 0}, {"y", 0}}),
                                  key(2, {{"x", 2}, {"y", 0}})})}}});
  auto parent = rig();
  auto &nest = attach(parent, 0);
  nest["type"] = 5;
  nest["subArmature"] = "child";
  nest["subAnimation"] = "idle";
  nest["subOffset"] = .5;
  nest["subSpeed"] = -1;
  nest["subPlayTimes"] = 0;
  nest["position"] = {0, 0};
  nest["scale"] = {1, 1};
  nest["rotation"] = 0;
  Player p(parent.dump(), atlas.dump(), [&](const std::string &) { return child.dump(); });
  p.play("idle");
  p.seek(.25);
  require(near(p.draws()[0].vertices[0].x, 175), "reverse nested clock");
  p.seek(.75);
  require(near(p.draws()[0].vertices[0].x, 125), "reverse nested wrap");
}

void nestedPhysics(const Json &atlas) {
  auto child = rig();
  mesh(attach(child, 0));
  child["runtimePhysics"] = true;
  child["constraints"] = Json::array({{{"type", "physics"},
      {"boneIndices", {0}}, {"x", 1}, {"y", 0}, {"limit", 20},
      {"step", 1. / 60}, {"inertia", 1}, {"strength", 30},
      {"mass", 1}, {"damping", .9}, {"mix", 1}}});
  child["animations"][0]["duration"] = 2;
  child["animations"][0]["bones"] = Json::array({{{"boneIndex", 0},
      {"translate", Json::array({key(0, {{"x", 0}, {"y", 0}}),
                                  key(2, {{"x", 2}, {"y", 0}})})}}});
  auto parent = rig();
  parent["animations"][0]["duration"] = 2;
  auto &nest = attach(parent, 0);
  nest["type"] = 5;
  nest["subArmature"] = "child";
  nest["subAnimation"] = "idle";
  nest["subOffset"] = 0;
  nest["subSpeed"] = 1;
  nest["subPlayTimes"] = 0;
  nest["position"] = {0, 0};
  nest["scale"] = {1, 1};
  nest["rotation"] = 0;
  Player p(parent.dump(), atlas.dump(), [&](const std::string &) { return child.dump(); });
  Player direct(child.dump(), atlas.dump());
  p.play("idle");
  direct.play("idle");
  for (int i = 0; i < 30; ++i) {
    p.advance(1. / 60);
    direct.advance(1. / 60);
    if (!near(p.draws()[0].vertices[0].x, direct.draws()[0].vertices[0].x))
      std::cerr << "physics frame " << i << ": " << p.draws()[0].vertices[0].x
                << " vs " << direct.draws()[0].vertices[0].x << '\n';
    require(near(p.draws()[0].vertices[0].x, direct.draws()[0].vertices[0].x),
            "nested incremental physics");
  }
  p.seek(.25);
  direct.seek(.25);
  require(near(p.draws()[0].vertices[0].x, direct.draws()[0].vertices[0].x),
          "nested physics backward seek");
}

void emptySkins(const Json &atlas) {
  auto sk = rig();
  sk["skins"] = Json::array();
  sk["animations"][0]["slots"] = Json::array({{{"slotIndex", 0},
      {"displayIndex", Json::array({key(0, 0)})},
      {"displayAttachment", Json::array({"head"})}}});
  Player p(sk.dump(), atlas.dump());
  p.play("idle");
  p.advance(.1);
  require(p.draws().empty() && p.setSkin(""), "empty skins with named display track");
}
} // namespace

int main() {
  try {
    const auto atlas = read("sample_atlas.json");
    linkedMesh(atlas);
    masks(atlas);
    timelines(atlas);
    fadeAndNest(atlas);
    fadeChannels(atlas);
    reverseNested(atlas);
    nestedPhysics(atlas);
    emptySkins(atlas);
  } catch (const std::exception &error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
}
