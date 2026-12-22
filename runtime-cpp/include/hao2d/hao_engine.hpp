#pragma once
#include "player.hpp"
#include <hao/three/BufferGeometry.hpp>
namespace hao2d {
// Cache by Draw::id within one player. Submit in the order returned by draws().
class HaoGeometry {
  using Attribute = hao::three::BufferAttribute;
  std::shared_ptr<Attribute> positions;

public:
  std::shared_ptr<hao::three::BufferGeometry> geometry =
      std::make_shared<hao::three::BufferGeometry>();
  explicit HaoGeometry(const Draw &draw) { update(draw); }
  void update(const Draw &d) {
    if (!positions) {
      positions = std::make_shared<Attribute>(std::vector<float>{}, 3);
      geometry->setAttribute("position", positions);
    }
    positions->floatArray.resize(3 * d.vertices.size());
    auto uv = geometry->getAttribute("uv");
    if (!uv) {
      uv = std::make_shared<Attribute>(std::vector<float>{}, 2);
      geometry->setAttribute("uv", uv);
    }
    const auto oldUvSize = uv->floatArray.size();
    uv->floatArray.resize(2 * d.vertices.size());
    bool uvChanged = oldUvSize != uv->floatArray.size();
    for (size_t n = 0; n < d.vertices.size(); ++n) {
      const auto &v = d.vertices[n];
      if (uv->floatArray[2 * n] != v.u || uv->floatArray[2 * n + 1] != v.v) {
        uv->floatArray[2 * n] = v.u;
        uv->floatArray[2 * n + 1] = v.v;
        uvChanged = true;
      }
    }
    if (uvChanged)
      uv->markNeedsUpdate();
    if (!geometry->index ||
        geometry->index->dataType != hao::three::AttributeDataType::Uint32)
      geometry->setIndex(std::make_shared<Attribute>(d.indices));
    else if (geometry->index->uint32Array != d.indices) {
      geometry->index->uint32Array = d.indices;
      geometry->index->markNeedsUpdate();
    }
    size_t i = 0;
    for (auto v : d.vertices) {
      positions->floatArray.at(i++) = v.x;
      positions->floatArray.at(i++) = v.y;
      ++i;
    }
    positions->markNeedsUpdate();
    geometry->hasBoundingSphere = geometry->hasBoundingBox = false;
  }
};
} // namespace hao2d
