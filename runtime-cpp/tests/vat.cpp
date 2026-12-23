#include "hao2d/vat.hpp"

#include <cmath>
#include <iostream>
#include <stdexcept>
#include <string>

namespace {
void require(bool cond, const char *msg) {
  if (!cond)
    throw std::runtime_error(msg);
}

bool near(double a, double b, double eps = 1e-4) {
  return std::abs(a - b) <= eps;
}
} // namespace

int main() {
  try {
    const std::string sampleVat = R"JSON({
      "format": "hao2d-vat",
      "version": 1,
      "armatureName": "hero",
      "skin": "default",
      "ppu": 100,
      "sampleFps": 30,
      "vertexCount": 3,
      "totalFrames": 16,
      "positionTexture": "hero_vat_pos.png",
      "colorTexture": "hero_vat_color.png",
      "encoding": {
        "type": "rgba8-xy16",
        "channelLayout": "R=X_hi, G=X_lo, B=Y_hi, A=Y_lo",
        "rowOrder": "top-to-bottom",
        "filter": "point",
        "colorSpace": "linear"
      },
      "bounds": { "minX": -100, "maxX": 100, "minY": -50, "maxY": 150 },
      "textures": ["hero.png"],
      "mesh": {
        "vertexCount": 3,
        "uvs": [0, 0, 1, 0, 0, 1],
        "basePositions": [-10, 0, 10, 0, 0, 20],
        "submeshes": [
          { "materialIndex": 0, "blendMode": 0, "indices": [0, 1, 2] }
        ]
      },
      "clips": [
        {
          "name": "idle",
          "startFrame": 0,
          "frameCount": 10,
          "duration": 0.9,
          "fps": 10,
          "events": [
            { "time": 0.0, "name": "start", "stringParam": "s0", "intParam": 1, "floatParam": 0.5 },
            { "time": 0.45, "name": "step", "stringParam": "left", "intParam": 2, "floatParam": 1.25 }
          ]
        },
        {
          "name": "run",
          "startFrame": 10,
          "frameCount": 6,
          "duration": 0.5,
          "fps": 10,
          "events": [
            { "time": 0.5, "name": "finish", "stringParam": "", "intParam": 9, "floatParam": 0.0 }
          ]
        }
      ]
    })JSON";

    const auto asset = hao2d::VatAsset::parse(sampleVat);
    require(asset.armatureName == "hero", "armatureName");
    require(asset.vertexCount == 3 && asset.totalFrames == 16, "dimensions");
    require(asset.hasColorTexture(), "colorTexture");
    require(asset.submeshes.size() == 1 && asset.submeshes[0].indices.size() == 3,
            "submeshes");
    require(asset.clipIndex("run") == 1, "clipIndex");
    require(asset.findClip("missing") == nullptr, "missing clip");

    const auto minP = hao2d::decodeVatPos(0, 0, 0, 0, asset.bounds);
    const auto maxP = hao2d::decodeVatPos(255, 255, 255, 255, asset.bounds);
    const auto midP = hao2d::decodeVatPos(128, 0, 128, 0, asset.bounds);
    require(near(minP[0], -100.0) && near(minP[1], -50.0), "decode min");
    require(near(maxP[0], 100.0) && near(maxP[1], 150.0), "decode max");
    require(near(midP[0], 0.0, 0.01) && near(midP[1], 50.0, 0.01), "decode mid");

    hao2d::VatBatch batch(asset, 2);
    require(batch.count() == 2 && batch.animParams().size() == 8, "batch size");
    require(batch.play(0, "idle", true, 0.0), "play idle");
    require(batch.play(1, "run", false, 0.25), "play run");
    batch.setAlpha(1, 0.5f);

    batch.advance(0.45);
    const auto &p = batch.animParams();
    require(near(p[0], 0.0) && near(p[1], 10.0) && near(p[2], 4.5) && near(p[3], 1.0),
            "instance 0 mid idle");
    require(near(p[4], 10.0) && near(p[5], 6.0) && near(p[6], 5.0) && near(p[7], 0.5),
            "instance 1 clamped end of run");
    const auto ev1 = batch.takeEvents();
    require(ev1.size() == 3, "expected 3 events on first advance");
    require(ev1[0].instanceIndex == 0 && ev1[0].event.name == "start" &&
                ev1[0].event.stringParam == "s0" && ev1[0].event.intParam == 1,
            "event 0");
    require(ev1[1].instanceIndex == 0 && ev1[1].event.name == "step" &&
                ev1[1].event.stringParam == "left" && near(ev1[1].event.floatParam, 1.25),
            "event 1");
    require(ev1[2].instanceIndex == 1 && ev1[2].clipName == "run" &&
                ev1[2].event.name == "finish" && ev1[2].event.intParam == 9,
            "event 2");
    require(batch.takeEvents().empty(), "takeEvents clears queue");

    batch.advance(0.9);
    require(near(batch.animParams()[2], 4.5), "instance 0 looped idle");
    const auto ev2 = batch.takeEvents();
    require(ev2.size() == 2 && ev2[0].event.name == "start" &&
                ev2[1].event.name == "step",
            "looped events for instance 0 only");

    bool threw = false;
    try {
      hao2d::VatAsset::parse(R"({"format":"other","version":1})");
    } catch (const std::invalid_argument &) {
      threw = true;
    }
    require(threw, "invalid format throws");
    return 0;
  } catch (const std::exception &e) {
    std::cerr << e.what() << '\n';
    return 1;
  }
}
