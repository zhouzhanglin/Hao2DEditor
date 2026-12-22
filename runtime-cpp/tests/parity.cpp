#include "../third_party/json.hpp"
#include "hao2d/player.hpp"
#include <cmath>
#include <fstream>
#include <iostream>

using Json = nlohmann::json;

std::string read(const char *path) {
  std::ifstream input(path);
  return {std::istreambuf_iterator<char>(input), {}};
}

int main() {
  const auto frames = Json::parse(read("parity_frames.json"));
  hao2d::Player player(read("parity_ske.json"), read("parity_atlas.json"));
  std::string skin, mode;
  double elapsed = 0, maxError = 0;
  size_t frameIndex = 0;
  for (const auto &frame : frames) {
    if (skin != frame.at("skin").get<std::string>() ||
        mode != frame.at("mode").get<std::string>()) {
      skin = frame.at("skin").get<std::string>();
      mode = frame.at("mode").get<std::string>();
      if (!player.setSkin(skin))
        return 1;
      player.play("idle", false);
      elapsed = 0;
    }
    const double time = frame.at("time");
    if (mode == "seek")
      player.seek(time);
    else if (time > elapsed)
      player.advance(1. / 60);
    elapsed = time;

    const auto &positions = frame.at("positions");
    size_t index = 0;
    for (const auto &draw : player.draws())
      for (const auto &vertex : draw.vertices)
        for (float actual : {vertex.x, vertex.y}) {
          if (index >= positions.size())
            return 2;
          const double expected = positions.at(index).get<double>();
          const double error = std::abs(actual - expected);
          if (!(error <= .002)) {
            std::cerr << "frame " << frameIndex << " (" << skin << ", " << mode
                      << ", " << time << "), slot " << draw.slot
                      << ", coordinate " << index << ": " << actual << " vs "
                      << expected << '\n';
            return 3;
          }
          maxError = std::max(maxError, error);
          ++index;
        }
    if (index != positions.size())
      return 4;
    ++frameIndex;
  }
  std::cout << frameIndex << " frames, max error " << maxError << " px\n";
}
