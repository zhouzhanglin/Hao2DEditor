#pragma once
#include <array>
#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>
namespace hao2d {
struct Vertex {
  float x, y, u, v;
};
struct Draw {
  std::string image, slot;
  int blend;
  std::array<float, 4> color;
  std::vector<Vertex> vertices;
  std::vector<std::uint32_t> indices;
  // Stable within one player for a slot attachment, including nested draws.
  std::string id;
};
struct Event {
  std::string name, stringParam;
  int intParam = 0;
  double floatParam = 0, time = 0;
};
class Player {
  struct State;
  struct Atlas;
  std::unique_ptr<State> s;

public:
  using Resolver = std::function<std::string(const std::string &armatureName)>;
  Player(const std::string &skeletonJson, const std::string &atlasJson,
         Resolver resolver = {});
  ~Player();
  Player(Player &&) noexcept;
  Player &operator=(Player &&) noexcept;
  Player(const Player &) = delete;
  Player &operator=(const Player &) = delete;
  bool setSkin(const std::string &name);
  bool setSlotAttachment(const std::string &slot, const std::string &attachment);
  bool setSlotVisible(const std::string &slot, bool visible);
  bool setSlotDisplayIndex(const std::string &slot, int index);
  void stop();
  void play(const std::string &name, bool loop = true);
  void crossFade(const std::string &name, double duration = 0.2,
                 bool loop = true);
  std::vector<std::string> takeEvents();
  std::vector<Event> takeEventFrames();
  void seek(double seconds);
  void advance(double seconds);
  double time() const;
  double duration() const;
  // Borrowed frame data. Use it before the next player update.
  const std::vector<Draw> &draws() const;

private:
  void seekClock(double seconds, double elapsed, bool forward = false);
  Player(const std::string &skeletonJson, std::shared_ptr<const Atlas> atlas,
         Resolver resolver);
};
} // namespace hao2d
