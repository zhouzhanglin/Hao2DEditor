#include "hao2d/vat.hpp"
#include "json.hpp"

#include <algorithm>
#include <cmath>
#include <stdexcept>

namespace hao2d {
namespace {
using J = nlohmann::json;

void check(bool ok, const char *msg) {
  if (!ok)
    throw std::invalid_argument(msg);
}

double wrapOrClampTime(double t, double duration, bool loop) {
  if (!std::isfinite(t) || duration <= 0.0)
    return 0.0;
  if (loop) {
    if (t < 0.0 || t >= duration) {
      t = std::fmod(t, duration);
      if (t < 0.0)
        t += duration;
    }
    return t;
  }
  return std::clamp(t, 0.0, duration);
}
} // namespace

VatAsset VatAsset::parse(const std::string &vatJson) {
  const J j = J::parse(vatJson);
  check(j.is_object(), "VAT metadata must be a JSON object");
  check(j.value("format", std::string{}) == "hao2d-vat", "invalid VAT format");
  check(j.value("version", 0) == 1, "unsupported VAT version");
  if (j.contains("encoding") && j.at("encoding").is_object()) {
    const auto &enc = j.at("encoding");
    check(enc.value("type", std::string{"rgba8-xy16"}) == "rgba8-xy16",
          "unsupported VAT encoding");
  }

  VatAsset asset;
  asset.armatureName = j.value("armatureName", std::string{});
  asset.skin = j.value("skin", std::string{});
  asset.ppu = j.value("ppu", 100.0f);
  check(std::isfinite(asset.ppu) && asset.ppu > 0.0f, "invalid VAT ppu");
  asset.sampleFps = j.value("sampleFps", 30.0);
  check(std::isfinite(asset.sampleFps) && asset.sampleFps > 0.0,
        "invalid VAT sampleFps");

  const int vc = j.value("vertexCount", 0);
  const int tf = j.value("totalFrames", 0);
  check(vc >= 0 && tf >= 0, "invalid VAT dimensions");
  asset.vertexCount = static_cast<std::uint32_t>(vc);
  asset.totalFrames = static_cast<std::uint32_t>(tf);

  asset.positionTexture = j.value("positionTexture", std::string{});
  if (j.contains("colorTexture") && j.at("colorTexture").is_string())
    asset.colorTexture = j.at("colorTexture").get<std::string>();

  const auto &b = j.at("bounds");
  asset.bounds.minX = b.at("minX").get<float>();
  asset.bounds.maxX = b.at("maxX").get<float>();
  asset.bounds.minY = b.at("minY").get<float>();
  asset.bounds.maxY = b.at("maxY").get<float>();

  asset.textures = j.value("textures", std::vector<std::string>{});

  const auto &mesh = j.at("mesh");
  const int meshVc = mesh.value("vertexCount", vc);
  check(meshVc == vc, "VAT mesh vertexCount mismatch");
  asset.uvs = mesh.value("uvs", std::vector<float>{});
  asset.basePositions = mesh.value("basePositions", std::vector<float>{});
  check(asset.uvs.size() == size_t(asset.vertexCount) * 2,
        "invalid VAT UV count");
  check(asset.basePositions.empty() ||
            asset.basePositions.size() == size_t(asset.vertexCount) * 2,
        "invalid VAT basePositions count");

  for (const auto &sm : mesh.value("submeshes", J::array())) {
    VatSubmesh sub;
    sub.materialIndex = sm.value("materialIndex", 0);
    sub.blendMode = sm.value("blendMode", 0);
    sub.indices = sm.value("indices", std::vector<std::uint32_t>{});
    check(sub.indices.size() % 3 == 0, "invalid VAT submesh indices");
    for (auto idx : sub.indices)
      check(idx < asset.vertexCount, "VAT index out of range");
    asset.submeshes.push_back(std::move(sub));
  }

  for (const auto &c : j.value("clips", J::array())) {
    VatClip clip;
    clip.name = c.at("name").get<std::string>();
    clip.startFrame = c.at("startFrame").get<int>();
    clip.frameCount = c.at("frameCount").get<int>();
    clip.duration = c.value("duration", 0.0);
    clip.fps = c.value("fps", asset.sampleFps);
    check(clip.startFrame >= 0 && clip.frameCount >= 1, "invalid VAT clip");
    check(static_cast<std::uint64_t>(clip.startFrame) +
                  static_cast<std::uint64_t>(clip.frameCount) <=
              asset.totalFrames,
          "VAT clip exceeds totalFrames");
    if (c.contains("events") && c.at("events").is_array()) {
      for (const auto &ev : c.at("events")) {
        VatEvent item;
        item.time = ev.at("time").get<double>();
        item.name = ev.at("name").get<std::string>();
        item.stringParam = ev.value("stringParam", std::string{});
        item.intParam = ev.value("intParam", 0);
        item.floatParam = ev.value("floatParam", 0.0);
        clip.events.push_back(std::move(item));
      }
      std::stable_sort(clip.events.begin(), clip.events.end(),
                       [](const VatEvent &a, const VatEvent &b) {
                         return a.time < b.time;
                       });
    }
    asset.clips.push_back(std::move(clip));
  }

  return asset;
}

int VatAsset::clipIndex(const std::string &name) const {
  for (size_t i = 0; i < clips.size(); ++i) {
    if (clips[i].name == name)
      return static_cast<int>(i);
  }
  return -1;
}

const VatClip *VatAsset::findClip(const std::string &name) const {
  int idx = clipIndex(name);
  return idx >= 0 ? &clips[static_cast<size_t>(idx)] : nullptr;
}

std::array<float, 2> decodeVatPos(std::uint8_t r, std::uint8_t g,
                                  std::uint8_t b, std::uint8_t a,
                                  const VatBounds &bounds) {
  const double nx = (double(r) * 256.0 + double(g)) / 65535.0;
  const double ny = (double(b) * 256.0 + double(a)) / 65535.0;
  return {float(double(bounds.minX) +
                (double(bounds.maxX) - double(bounds.minX)) * nx),
          float(double(bounds.minY) +
                (double(bounds.maxY) - double(bounds.minY)) * ny)};
}

VatBatch::VatBatch(const VatAsset &asset, size_t count) : clips_(asset.clips) {
  resize(count);
}

void VatBatch::resize(size_t count) {
  const size_t oldSize = instances_.size();
  instances_.resize(count);
  params_.resize(count * 4, 0.0f);
  const int defaultClip = clips_.empty() ? -1 : 0;
  for (size_t i = oldSize; i < count; ++i) {
    instances_[i].clip = defaultClip;
    syncInstance(i);
  }
}

void VatBatch::syncInstance(size_t index) {
  if (index >= instances_.size())
    return;
  const auto &st = instances_[index];
  float *dst = params_.data() + index * 4;
  if (st.clip < 0 || static_cast<size_t>(st.clip) >= clips_.size()) {
    dst[0] = 0.0f;
    dst[1] = 1.0f;
    dst[2] = 0.0f;
    dst[3] = st.alpha;
    return;
  }
  const auto &clip = clips_[static_cast<size_t>(st.clip)];
  const int maxFrame = std::max(0, clip.frameCount - 1);
  double localFrame = 0.0;
  if (maxFrame > 0 && clip.duration > 0.0) {
    const double t = wrapOrClampTime(st.time, clip.duration, st.loop);
    localFrame = std::clamp((t / clip.duration) * double(maxFrame), 0.0,
                            double(maxFrame));
  }
  dst[0] = float(clip.startFrame);
  dst[1] = float(clip.frameCount);
  dst[2] = float(localFrame);
  dst[3] = st.alpha;
}

bool VatBatch::play(size_t index, const std::string &clipName, bool loop,
                    double startTime) {
  for (size_t i = 0; i < clips_.size(); ++i) {
    if (clips_[i].name == clipName)
      return playClip(index, i, loop, startTime);
  }
  return false;
}

bool VatBatch::playClip(size_t index, size_t clipIndex, bool loop,
                        double startTime) {
  if (index >= instances_.size() || clipIndex >= clips_.size())
    return false;
  auto &st = instances_[index];
  st.clip = static_cast<int>(clipIndex);
  st.loop = loop;
  st.paused = false;
  st.time = wrapOrClampTime(startTime, clips_[clipIndex].duration, loop);
  st.startEvents = startTime <= 0.0;
  syncInstance(index);
  return true;
}

void VatBatch::seek(size_t index, double seconds) {
  if (index >= instances_.size())
    return;
  auto &st = instances_[index];
  st.startEvents = false;
  if (st.clip >= 0 && static_cast<size_t>(st.clip) < clips_.size()) {
    st.time = wrapOrClampTime(seconds,
                              clips_[static_cast<size_t>(st.clip)].duration,
                              st.loop);
  } else {
    st.time = 0.0;
  }
  syncInstance(index);
}

void VatBatch::setSpeed(size_t index, double speed) {
  if (index >= instances_.size() || !std::isfinite(speed))
    return;
  instances_[index].speed = speed;
}

void VatBatch::setPaused(size_t index, bool paused) {
  if (index >= instances_.size())
    return;
  instances_[index].paused = paused;
}

void VatBatch::setLoop(size_t index, bool loop) {
  if (index >= instances_.size())
    return;
  instances_[index].loop = loop;
  syncInstance(index);
}

void VatBatch::setAlpha(size_t index, float alpha) {
  if (index >= instances_.size())
    return;
  instances_[index].alpha = alpha;
  params_[index * 4 + 3] = alpha;
}

double VatBatch::time(size_t index) const {
  return index < instances_.size() ? instances_[index].time : 0.0;
}

double VatBatch::duration(size_t index) const {
  if (index >= instances_.size())
    return 0.0;
  const int c = instances_[index].clip;
  if (c < 0 || static_cast<size_t>(c) >= clips_.size())
    return 0.0;
  return clips_[static_cast<size_t>(c)].duration;
}

int VatBatch::activeClip(size_t index) const {
  return index < instances_.size() ? instances_[index].clip : -1;
}

void VatBatch::advance(double dt) {
  if (!std::isfinite(dt) || dt == 0.0)
    return;
  for (size_t i = 0; i < instances_.size(); ++i) {
    auto &st = instances_[i];
    if (st.paused || st.clip < 0 ||
        static_cast<size_t>(st.clip) >= clips_.size())
      continue;
    const auto &clip = clips_[static_cast<size_t>(st.clip)];
    const double step = dt * st.speed;
    const double prev = st.time;
    const double raw = prev + step;
    if (!clip.events.empty() && step > 0.0) {
      auto emit = [&](double lo, double hi) {
        auto first = std::upper_bound(
            clip.events.begin(), clip.events.end(), lo,
            [](double t, const VatEvent &ev) { return t < ev.time; });
        for (; first != clip.events.end() && first->time <= hi; ++first)
          events_.push_back({i, clip.name, *first});
      };
      const double lo = st.startEvents ? std::nextafter(0.0, -1.0) : prev;
      st.startEvents = false;
      if (st.loop && clip.duration > 0.0 && raw >= clip.duration) {
        emit(lo, clip.duration);
        const int cycles =
            std::min(10000, static_cast<int>(std::floor(raw / clip.duration)));
        for (int c = 1; c < cycles; ++c)
          emit(-1.0, clip.duration);
        emit(-1.0, std::fmod(raw, clip.duration));
      } else {
        emit(lo, std::min(raw, clip.duration));
      }
    } else if (step > 0.0) {
      st.startEvents = false;
    }
    if (clip.duration > 0.0) {
      st.time = wrapOrClampTime(raw, clip.duration, st.loop);
    }
    syncInstance(i);
  }
}

std::vector<VatInstanceEvent> VatBatch::takeEvents() {
  std::vector<VatInstanceEvent> out;
  out.swap(events_);
  return out;
}

} // namespace hao2d
