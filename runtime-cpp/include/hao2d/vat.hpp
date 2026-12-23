#pragma once
#include <array>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace hao2d {

struct VatBounds {
  float minX = 0.0f;
  float maxX = 0.0f;
  float minY = 0.0f;
  float maxY = 0.0f;
};

struct VatSubmesh {
  int materialIndex = 0;
  int blendMode = 0;
  std::vector<std::uint32_t> indices;
};

struct VatEvent {
  double time = 0.0;
  std::string name;
  std::string stringParam;
  int intParam = 0;
  double floatParam = 0.0;
};

struct VatInstanceEvent {
  size_t instanceIndex = 0;
  std::string clipName;
  VatEvent event;
};

struct VatClip {
  std::string name;
  int startFrame = 0;
  int frameCount = 1;
  double duration = 0.0;
  double fps = 30.0;
  std::vector<VatEvent> events;
};

struct VatAsset {
  std::string armatureName;
  std::string skin;
  float ppu = 100.0f;
  double sampleFps = 30.0;
  std::uint32_t vertexCount = 0;
  std::uint32_t totalFrames = 0;
  std::string positionTexture;
  std::string colorTexture;
  VatBounds bounds;
  std::vector<std::string> textures;
  std::vector<float> uvs;
  std::vector<float> basePositions;
  std::vector<VatSubmesh> submeshes;
  std::vector<VatClip> clips;

  static VatAsset parse(const std::string &vatJson);

  int clipIndex(const std::string &name) const;
  const VatClip *findClip(const std::string &name) const;
  bool hasColorTexture() const { return !colorTexture.empty(); }
};

std::array<float, 2> decodeVatPos(std::uint8_t r, std::uint8_t g,
                                  std::uint8_t b, std::uint8_t a,
                                  const VatBounds &bounds);

// CPU-side animation state for GPU-instanced VAT characters.
// Produces a tightly packed vec4 array per instance:
//   (startFrame, frameCount, localFrame, alpha)
class VatBatch {
  struct InstanceState {
    int clip = -1;
    double time = 0.0;
    double speed = 1.0;
    bool loop = true;
    bool paused = false;
    bool startEvents = true;
    float alpha = 1.0f;
  };

  std::vector<VatClip> clips_;
  std::vector<InstanceState> instances_;
  std::vector<float> params_;
  std::vector<VatInstanceEvent> events_;

  void syncInstance(size_t index);

public:
  explicit VatBatch(const VatAsset &asset, size_t count = 1);

  size_t count() const { return instances_.size(); }
  void resize(size_t count);

  bool play(size_t index, const std::string &clipName, bool loop = true,
            double startTime = 0.0);
  bool playClip(size_t index, size_t clipIndex, bool loop = true,
                double startTime = 0.0);
  void seek(size_t index, double seconds);
  void setSpeed(size_t index, double speed);
  void setPaused(size_t index, bool paused);
  void setLoop(size_t index, bool loop);
  void setAlpha(size_t index, float alpha);

  double time(size_t index) const;
  double duration(size_t index) const;
  int activeClip(size_t index) const;

  void advance(double dt);
  std::vector<VatInstanceEvent> takeEvents();

  // 4 floats per instance: (startFrame, frameCount, localFrame, alpha).
  const std::vector<float> &animParams() const { return params_; }
};

} // namespace hao2d
