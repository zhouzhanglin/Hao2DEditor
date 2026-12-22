#include "hao2d/player.hpp"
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
struct Point {
  double x, y;
};
struct Matrix {
  double a = 1, b = 0, c = 0, d = 1, x = 0, y = 0;
  Point apply(Point p) const {
    return {a * p.x + c * p.y + x, b * p.x + d * p.y + y};
  }
  Matrix operator*(Matrix m) const {
    auto t = apply({m.x, m.y});
    return {a * m.a + c * m.b,
            b * m.a + d * m.b,
            a * m.c + c * m.d,
            b * m.c + d * m.d,
            t.x,
            t.y};
  }
};
using Pose = std::array<double, 7>;
Matrix matrix(Pose p) {
  constexpr double rad = 3.141592653589793 / 180;
  double x = (p[2] + p[5]) * rad, y = (p[2] + p[6]) * rad;
  return {cos(x) * p[3], sin(x) * p[3], -sin(y) * p[4],
          cos(y) * p[4], p[0],          p[1]};
}
constexpr double timeEpsilon = 1e-10;
struct Curve {
  int easing = 0;
  std::array<double, 4> points{};
  double sample(double percent) const {
    if (easing == 1)
      return 0;
    if (easing != 2)
      return std::clamp(percent, 0., 1.);
    auto bezier = [](double t, double x, double y) {
      double u = 1 - t;
      return 3 * u * t * (u * x + t * y) + t * t * t;
    };
    double lo = 0, hi = 1;
    for (int i = 0; i < 12; ++i) {
      double mid = (lo + hi) * .5;
      if (bezier(mid, points[0], points[2]) < percent)
        lo = mid;
      else
        hi = mid;
    }
    return bezier((lo + hi) * .5, points[1], points[3]);
  }
};
Curve readCurve(const J &frame) {
  Curve curve;
  curve.easing = frame.value("easing", 0);
  if (curve.easing == 2) {
    auto points = frame.find("curve");
    if (points != frame.end() && points->is_array() && points->size() == 4 &&
        std::all_of(points->begin(), points->end(),
                    [](const J &value) { return value.is_number(); }))
      curve.points = points->get<std::array<double, 4>>();
    else
      curve.easing = 0;
  }
  return curve;
}
template <class Frame>
auto afterTime(const std::vector<Frame> &frames, double time) {
  return std::upper_bound(
      frames.begin(), frames.end(), time + timeEpsilon,
      [](double t, const Frame &frame) { return t < frame.t; });
}
struct Key {
  double t, x, y;
  Curve curve;
};
struct Track {
  size_t bone, offset;
  std::vector<Key> keys;
  void sample(double t, Pose &p) const {
    auto next = afterTime(keys, t);
    if (next == keys.begin())
      return;
    const auto &a = *std::prev(next);
    const auto &b = next == keys.end() ? a : *next;
    double f = next == keys.end()
                   ? 0
                   : a.curve.sample(b.t > a.t ? (t - a.t) / (b.t - a.t) : 1.);
    p[offset] = a.x + (b.x - a.x) * f;
    if (offset != 2)
      p[offset + 1] = a.y + (b.y - a.y) * f;
  }
};
struct ConstraintParams {
  double mix = 1.;
  double mixRotate = 1.;
  double mixX = 1.;
  double mixY = 1.;
  double mixScaleX = 1.;
  double mixScaleY = 1.;
  double mixShearY = 1.;
  double offsetRotate = 0.;
  double offsetX = 0.;
  double offsetY = 0.;
  double offsetScaleX = 0.;
  double offsetScaleY = 0.;
  double offsetShearY = 0.;
  double position = 0.;
  double spacing = 0.;
  double rotateMix = 1.;
  double translateMix = 1.;
  double inertia = 1.;
  double strength = 100.;
  double damping = 1.;
  double mass = 1.;
  double wind = 0.;
  double gravity = 0.;
};
using Parameter = double ConstraintParams::*;
struct ParameterField {
  const char *name;
  Parameter member;
};
constexpr ParameterField constraintFields[] = {
    {"mix", &ConstraintParams::mix},
    {"mixRotate", &ConstraintParams::mixRotate},
    {"mixX", &ConstraintParams::mixX},
    {"mixY", &ConstraintParams::mixY},
    {"mixScaleX", &ConstraintParams::mixScaleX},
    {"mixScaleY", &ConstraintParams::mixScaleY},
    {"mixShearY", &ConstraintParams::mixShearY},
    {"offsetRotate", &ConstraintParams::offsetRotate},
    {"offsetX", &ConstraintParams::offsetX},
    {"offsetY", &ConstraintParams::offsetY},
    {"offsetScaleX", &ConstraintParams::offsetScaleX},
    {"offsetScaleY", &ConstraintParams::offsetScaleY},
    {"offsetShearY", &ConstraintParams::offsetShearY},
    {"position", &ConstraintParams::position},
    {"spacing", &ConstraintParams::spacing},
    {"rotateMix", &ConstraintParams::rotateMix},
    {"translateMix", &ConstraintParams::translateMix},
};
constexpr ParameterField physicsFields[] = {
    {"inertia", &ConstraintParams::inertia},
    {"strength", &ConstraintParams::strength},
    {"damping", &ConstraintParams::damping},
    {"mass", &ConstraintParams::mass},
    {"wind", &ConstraintParams::wind},
    {"gravity", &ConstraintParams::gravity},
    {"mix", &ConstraintParams::mix},
};
enum class ConstraintType { Ik, Transform, Path, Physics, Unknown };
struct Constraint {
  ConstraintType type = ConstraintType::Unknown;
  ConstraintParams params;
  std::vector<int> bones;
  int target = -1, order = 0, bendSign = 1, scaleYMode = 1;
  bool enabled = true, useBoneLength = false, local = false, relative = false;
  bool percentSpacing = false, rotateEnabled = true, scaleEnabled = true,
       translateEnabled = true;
  double x = 0, y = 0, rotate = 0, scaleX = 0, shearX = 0, step = 1. / 60,
         limit = .1;
};
struct ParameterTrack {
  Parameter member;
  Track sampler;
};
struct ConstraintTimeline {
  std::vector<ParameterTrack> tracks;
  std::vector<double> resets;
};
struct DeformFrame {
  double t;
  Curve curve;
  size_t start;
  std::vector<Point> offsets;
};
struct Deform {
  std::string attachment, skin;
  std::vector<DeformFrame> frames;
};
struct ColorFrame {
  double t;
  Curve curve;
  std::array<double, 4> color;
};
struct DisplayFrame {
  double t;
  int index;
  std::string attachment;
};
struct ChildFrame {
  double t;
  std::string animation;
  double offset, speed;
  int loops;
};
struct OrderFrame {
  double t;
  std::vector<int> order;
};
struct EventFrame {
  double t;
  Event event;
};
struct SlotTrack {
  std::vector<ColorFrame> colors;
  std::vector<DisplayFrame> displays;
  std::vector<ChildFrame> children;
};
struct Clip {
  std::string name;
  double duration = 0;
  std::vector<Track> tracks;
  std::vector<std::vector<Deform>> deforms;
  std::vector<EventFrame> events;
  std::vector<std::vector<SlotTrack>> slots;
  std::vector<OrderFrame> drawOrder;
  std::vector<ConstraintTimeline> constraintTimelines;
};
struct Influence {
  int bone;
  Point local;
  double weight;
};
struct Part {
  int bone;
  std::string attachment;
  bool boneSpace = false;
  bool clipping = false, inverse = false;
  std::string clipEnd;
  int slotIndex = 0, displayIndex = 0;
  std::string childAnimation;
  double childOffset = 0, childSpeed = 1;
  int childLoops = 0;
  std::unique_ptr<Player> child;
  Matrix local;
  std::vector<Point> points;
  std::vector<std::vector<Influence>> weights;
};
bool validMask(const std::vector<Vertex> &poly) {
  if (poly.size() < 3)
    return false;
  double area = 0;
  auto side = [](Vertex a, Vertex b, Vertex p) {
    return (double(b.x) - a.x) * (double(p.y) - a.y) -
           (double(b.y) - a.y) * (double(p.x) - a.x);
  };
  for (size_t i = 0; i < poly.size(); ++i) {
    auto a = poly[i], b = poly[(i + 1) % poly.size()];
    if (!std::isfinite(a.x) || !std::isfinite(a.y) ||
        (a.x == b.x && a.y == b.y))
      return false;
    area += double(a.x) * b.y - double(a.y) * b.x;
    for (size_t k = i + 2; k < poly.size(); ++k) {
      if (i == 0 && k + 1 == poly.size())
        continue;
      auto c = poly[k], d = poly[(k + 1) % poly.size()];
      const auto abC = side(a, b, c), abD = side(a, b, d), cdA = side(c, d, a),
                 cdB = side(c, d, b);
      if (((abC < 0 && abD > 0) || (abC > 0 && abD < 0)) &&
          ((cdA < 0 && cdB > 0) || (cdA > 0 && cdB < 0)))
        return false;
    }
  }
  return std::abs(area) > 1e-8;
}
// Clip each triangle against a convex polygon in world coordinates.
Draw clipConvex(const Draw &input, const std::vector<Vertex> &polygon,
                bool inverse) {
  Draw out{input.image, input.slot, input.blend, input.color, {}, {}, input.id};
  if (polygon.size() < 3)
    return inverse ? input : out;
  double area = 0;
  for (size_t i = 0; i < polygon.size(); i++) {
    auto a = polygon[i], b = polygon[(i + 1) % polygon.size()];
    area += a.x * b.y - a.y * b.x;
  }
  double sign = area >= 0 ? 1 : -1;
  auto side = [&](Vertex a, Vertex b, Vertex p) {
    return sign * ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x));
  };
  auto lerp = [](Vertex a, Vertex b, double t) {
    return Vertex{float(a.x + (b.x - a.x) * t), float(a.y + (b.y - a.y) * t),
                  float(a.u + (b.u - a.u) * t), float(a.v + (b.v - a.v) * t)};
  };
  auto half = [&](const std::vector<Vertex> &poly, Vertex a, Vertex b,
                  bool inside, std::vector<Vertex> &result) {
    result.clear();
    if (poly.empty())
      return;
    Vertex prev = poly.back();
    double ps = side(a, b, prev) * (inside ? 1 : -1);
    for (auto cur : poly) {
      double cs = side(a, b, cur) * (inside ? 1 : -1);
      if ((ps >= 0) != (cs >= 0))
        result.push_back(lerp(prev, cur, ps / (ps - cs)));
      if (cs >= 0)
        result.push_back(cur);
      prev = cur;
      ps = cs;
    }
  };
  auto emit = [&](const std::vector<Vertex> &poly) {
    if (poly.size() < 3)
      return;
    auto base = uint32_t(out.vertices.size());
    out.vertices.insert(out.vertices.end(), poly.begin(), poly.end());
    for (uint32_t k = 1; k + 1 < poly.size(); k++)
      out.indices.insert(out.indices.end(), {base, base + k, base + k + 1});
  };
  std::vector<Vertex> tri, scratch;
  for (size_t k = 0; k + 2 < input.indices.size(); k += 3) {
    tri.assign({input.vertices.at(input.indices[k]),
                input.vertices.at(input.indices[k + 1]),
                input.vertices.at(input.indices[k + 2])});
    for (size_t i = 0; i < polygon.size() && !tri.empty(); i++) {
      auto a = polygon[i], b = polygon[(i + 1) % polygon.size()];
      if (inverse) {
        half(tri, a, b, false, scratch);
        emit(scratch);
      }
      half(tri, a, b, true, scratch);
      tri.swap(scratch);
    }
    if (!inverse)
      emit(tri);
  }
  return out;
}
Draw clipDraw(const Draw &input, const std::vector<Vertex> &poly,
              bool inverse) {
  if (poly.size() < 3)
    return inverse ? input
                   : Draw{input.image, input.slot, input.blend, input.color,
                          {},          {},         input.id};
  auto cross = [](Vertex a, Vertex b, Vertex c) {
    return double(b.x - a.x) * (c.y - a.y) - double(b.y - a.y) * (c.x - a.x);
  };
  double area = 0;
  for (size_t i = 0; i < poly.size(); i++)
    area += double(poly[i].x) * poly[(i + 1) % poly.size()].y -
            double(poly[i].y) * poly[(i + 1) % poly.size()].x;
  double sign = area >= 0 ? 1 : -1;
  bool convex = true;
  for (size_t i = 0; i < poly.size(); i++)
    if (sign * cross(poly[i], poly[(i + 1) % poly.size()],
                     poly[(i + 2) % poly.size()]) <
        -1e-8)
      convex = false;
  if (convex)
    return clipConvex(input, poly, inverse);
  std::vector<size_t> ids;
  for (size_t i = 0; i < poly.size(); i++)
    ids.push_back(i);
  std::vector<std::vector<Vertex>> triangles;
  while (ids.size() > 3) {
    bool found = false;
    for (size_t i = 0; i < ids.size(); i++) {
      size_t a = ids[(i + ids.size() - 1) % ids.size()], b = ids[i],
             c = ids[(i + 1) % ids.size()];
      if (sign * cross(poly[a], poly[b], poly[c]) <= 1e-8)
        continue;
      bool occupied = false;
      for (size_t j : ids)
        if (j != a && j != b && j != c &&
            sign * cross(poly[a], poly[b], poly[j]) >= -1e-8 &&
            sign * cross(poly[b], poly[c], poly[j]) >= -1e-8 &&
            sign * cross(poly[c], poly[a], poly[j]) >= -1e-8) {
          occupied = true;
          break;
        }
      if (occupied)
        continue;
      triangles.push_back({poly[a], poly[b], poly[c]});
      ids.erase(ids.begin() + i);
      found = true;
      break;
    }
    if (!found)
      return input;
  }
  triangles.push_back({poly[ids[0]], poly[ids[1]], poly[ids[2]]});
  if (inverse) {
    Draw out = input;
    for (auto &tri : triangles)
      out = clipConvex(out, tri, true);
    return out;
  }
  Draw out{input.image, input.slot, input.blend, input.color, {}, {}, input.id};
  for (auto &tri : triangles) {
    auto piece = clipConvex(input, tri, false);
    uint32_t base = uint32_t(out.vertices.size());
    out.vertices.insert(out.vertices.end(), piece.vertices.begin(),
                        piece.vertices.end());
    for (auto index : piece.indices)
      out.indices.push_back(base + index);
  }
  return out;
}
} // namespace
struct Player::Atlas : J {
  explicit Atlas(J json) : J(std::move(json)) {}
};
struct Player::State {
  double ppu, t = 0, elapsed = 0;
  bool startEvents = false;
  bool loop = true;
  std::vector<int> parents;
  std::vector<std::vector<size_t>> children;
  std::vector<size_t> fkScratch;
  std::vector<bool> inheritRotation, inheritScale;
  std::vector<double> lengths;
  std::vector<Constraint> constraints;
  std::vector<size_t> constraintOrder;
  std::vector<Matrix> setupWorld;
  double physicsLastTime = 0;
  bool runtimeIK = true;
  struct PhysicsState {
    bool reset = true;
    double ux = 0, uy = 0, cx = 0, cy = 0, tx = 0, ty = 0, remaining = 0;
    double xOffset = 0, yOffset = 0, xVelocity = 0, yVelocity = 0, xLag = 0,
           yLag = 0;
    double rotateOffset = 0, rotateVelocity = 0, rotateLag = 0;
    double scaleOffset = 0, scaleVelocity = 0, scaleLag = 0;
  };
  std::vector<PhysicsState> physics;
  double physicsDelta = 0;
  bool physicsReset = true;
  double windX = 1, windY = 0, gravityX = 0, gravityY = 1;
  bool runtimePhysics = false;
  std::vector<Pose> setup, pose;
  std::vector<Matrix> world;
  std::vector<Part> parts;
  std::vector<Draw> output, visibleDraws;
  std::vector<size_t> drawSources;
  std::vector<int> frameDisplay, frameOrder;
  using Color = std::array<float, 4>;
  std::vector<Color> slotColors, frameColors, fadeColors;
  std::vector<int> fadeDisplay, fadeOrder;
  std::vector<Point> deformScratch;
  std::vector<int> defaultDisplay;
  std::vector<bool> defaultVisible;
  std::vector<int> displayOverrides;
  std::vector<bool> hiddenSlots;
  std::vector<std::string> activeSkins;
  Player::Resolver resolver;
  J skinSource;
  std::shared_ptr<const Atlas> atlas;
  std::vector<bool> stateDrivenSlots;
  std::vector<std::array<float, 4>> attachmentColors;
  std::vector<Clip> clips;
  std::vector<double> bindposes;
  std::vector<std::vector<std::string>> attachmentNames;
  std::vector<std::string> slotNames, slotSetupNames;
  const Clip *active = nullptr;
  std::vector<Pose> fadePose, mixedPose;
  double fadeDuration = 0, fadeElapsed = 0;
  std::vector<Event> events;
  void worldBone(size_t i) {
    auto m = matrix(pose[i]);
    int parent = parents[i];
    if (parent < 0) {
      world[i] = m;
      return;
    }
    auto p = world[parent];
    auto pos = p.apply({m.x, m.y});
    if (!inheritRotation[i]) {
      double x = inheritScale[i] ? std::hypot(p.a, p.b) : 1;
      double y = inheritScale[i] ? std::hypot(p.c, p.d) : 1;
      world[i] = {m.a * x, m.b * x, m.c * y, m.d * y, pos.x, pos.y};
    } else if (!inheritScale[i]) {
      double r = std::atan2(p.b, p.a), c = std::cos(r), s = std::sin(r);
      world[i] = {c * m.a - s * m.b,
                  s * m.a + c * m.b,
                  c * m.c - s * m.d,
                  s * m.c + c * m.d,
                  pos.x,
                  pos.y};
    } else
      world[i] = p * m;
  }
  void fk() {
    for (size_t i = 0; i < pose.size(); ++i)
      worldBone(i);
  }
  void fkFrom(size_t root) {
    fkScratch.clear();
    fkScratch.push_back(root);
    while (!fkScratch.empty()) {
      size_t bone = fkScratch.back();
      fkScratch.pop_back();
      worldBone(bone);
      const auto &descendants = children[bone];
      fkScratch.insert(fkScratch.end(), descendants.begin(), descendants.end());
    }
  }
  void place(int i, double x, double y) {
    int par = parents[i];
    if (par < 0) {
      pose[i][0] = x;
      pose[i][1] = y;
      return;
    }
    auto p = world[par];
    double det = p.a * p.d - p.b * p.c;
    if (std::abs(det) < 1e-8)
      return;
    x -= p.x;
    y -= p.y;
    pose[i][0] = (p.d * x - p.c * y) / det;
    pose[i][1] = (-p.b * x + p.a * y) / det;
  }
  void rotate(int i, double degrees, double mix) {
    constexpr double rad = 3.141592653589793 / 180;
    double cur = std::atan2(world[i].b, world[i].a) / rad;
    double delta = std::remainder(degrees - cur, 360.);
    if (delta == -180.)
      delta = 180.;
    double dest = mix >= 1 ? degrees : cur + delta * mix;
    int par = parents[i];
    if (par < 0 || !inheritRotation[i]) {
      pose[i][2] = dest;
      return;
    }
    auto p = world[par];
    double det = p.a * p.d - p.b * p.c;
    double x = std::cos(dest * rad), y = std::sin(dest * rad);
    pose[i][2] = std::abs(det) < 1e-8 ? dest - std::atan2(p.b, p.a) / rad
                                      : std::atan2((-p.b * x + p.a * y) / det,
                                                   (p.d * x - p.c * y) / det) /
                                            rad;
  }
  void stepPhysics(const Constraint &data, const ConstraintParams &p,
                   PhysicsState &state, int boneIndex) {
    constexpr double pi = 3.14159265358979323846;
    double delta = std::clamp(physicsDelta, 0., .5);
    auto applyTranslation = [&](double x, double y) {
      if (x == 0 && y == 0)
        return;
      place(boneIndex, world[boneIndex].x + x, world[boneIndex].y + y);
      fkFrom(boneIndex);
    };
    auto applyRotation = [&](double radians) {
      if (radians == 0)
        return;
      pose[boneIndex][2] += radians * 180 / pi;
      fkFrom(boneIndex);
    };
    const auto mix = p.mix;

    const auto massInverse = 1 / (p.mass > 0 ? p.mass : 1);
    if (mix == 0)
      return;

    const auto useX = data.x > 0;
    const auto useY = data.y > 0;
    const auto rotateOrShearX = data.rotate > 0 || data.shearX > 0;
    const auto useScaleX = data.scaleX > 0;
    const auto step = std::max(1e-4, data.step);
    const auto limit = std::max(0., data.limit);

    const auto bx = world[boneIndex].x;
    const auto by = world[boneIndex].y;

    const auto m00 = world[boneIndex].a;
    const auto m10 = world[boneIndex].b;
    const auto boneAngle = std::atan2(m10, m00);
    const auto worldScaleX = std::hypot(world[boneIndex].a, world[boneIndex].b);
    const auto worldScaleY = std::hypot(world[boneIndex].c, world[boneIndex].d);
    const auto boneLength = lengths[boneIndex];

    if (state.reset) {
      state.reset = false;
      state.ux = bx;
      state.uy = by;
      state.cx = bx;
      state.cy = by;
      state.tx = boneLength * m00;
      state.ty = boneLength * m10;
      return;
    }

    const auto aa = state.remaining;
    state.remaining += delta;

    const auto qx = limit * delta * std::abs(worldScaleX);
    const auto qy = limit * delta * std::abs(worldScaleY);
    const auto inertia = p.inertia;
    const auto f = 1;

    auto a = state.remaining;
    double dampingFactor = -1;
    double massTerm = 0;
    double strengthTerm = 0;
    double z = 0;
    auto angle = boneAngle;
    auto cos = std::cos(angle);
    auto sin = std::sin(angle);

    if (useX || useY) {
      if (useX) {
        const auto u = (state.ux - bx) * inertia;
        state.xOffset += u > qx ? qx : u < -qx ? -qx : u;
        state.ux = bx;
      }
      if (useY) {
        const auto u = (state.uy - by) * inertia;
        state.yOffset += u > qy ? qy : u < -qy ? -qy : u;
        state.uy = by;
      }
      if (a + 1e-12 >= step) {
        const auto xs = state.xOffset;
        const auto ys = state.yOffset;
        dampingFactor = std::pow(p.damping, 60 * step);
        massTerm = step * massInverse;
        strengthTerm = p.strength;
        const auto w = f * p.wind;
        const auto g = f * p.gravity;
        const auto ax = w * windX + g * gravityX;
        const auto ay = w * windY + g * gravityY;
        do {
          if (useX) {
            state.xVelocity += (ax - state.xOffset * strengthTerm) * massTerm;
            state.xOffset += state.xVelocity * step;
            state.xVelocity *= dampingFactor;
          }
          if (useY) {
            state.yVelocity -= (ay + state.yOffset * strengthTerm) * massTerm;
            state.yOffset += state.yVelocity * step;
            state.yVelocity *= dampingFactor;
          }
          a = std::max(0., a - step);
        } while (a + 1e-12 >= step);
        state.xLag = state.xOffset - xs;
        state.yLag = state.yOffset - ys;
      }
      z = std::max(0., 1 - a / step);
      if (useX)
        applyTranslation((state.xOffset - state.xLag * z) * mix * data.x, 0);
      if (useY)
        applyTranslation(0, (state.yOffset - state.yLag * z) * mix * data.y);
    }

    if (rotateOrShearX || useScaleX) {
      auto dx = state.cx - world[boneIndex].x;
      auto dy = state.cy - world[boneIndex].y;
      dx = dx > qx ? qx : dx < -qx ? -qx : dx;
      dy = dy > qy ? qy : dy < -qy ? -qy : dy;

      a = state.remaining;
      double rotateMix = 0;
      if (rotateOrShearX) {
        rotateMix = (data.rotate + data.shearX) * mix;
        z = state.rotateLag * std::max(0., 1 - aa / step);
        auto r = std::atan2(dy + state.ty, dx + state.tx) - angle -
                 (state.rotateOffset - z) * rotateMix;

        const auto invPi2 = 1 / (pi * 2);
        r -= std::ceil(r * invPi2 - 0.5) * pi * 2;
        state.rotateOffset += r * inertia;
        r = (state.rotateOffset - z) * rotateMix + angle;
        cos = std::cos(r);
        sin = std::sin(r);
        if (useScaleX) {
          const auto len = boneLength * worldScaleX;
          if (len > 0)
            state.scaleOffset += (dx * cos + dy * sin) * inertia / len;
        }
      } else {
        cos = std::cos(angle);
        sin = std::sin(angle);
        const auto len = boneLength * worldScaleX -
                         state.scaleLag * std::max(0., 1 - aa / step);
        if (len > 0)
          state.scaleOffset += (dx * cos + dy * sin) * inertia / len;
      }

      if (a + 1e-12 >= step) {
        if (dampingFactor == -1) {
          dampingFactor = std::pow(p.damping, 60 * step);
          massTerm = step * massInverse;
          strengthTerm = p.strength;
        }
        const auto ax = p.wind * windX + p.gravity * gravityX;
        const auto ay = p.wind * windY + p.gravity * gravityY;
        const auto rs = state.rotateOffset;
        const auto ss = state.scaleOffset;
        const auto h = boneLength / f;
        while (true) {
          a = std::max(0., a - step);
          if (useScaleX) {
            state.scaleVelocity +=
                (ax * cos - ay * sin - state.scaleOffset * strengthTerm) *
                massTerm;
            state.scaleOffset += state.scaleVelocity * step;
            state.scaleVelocity *= dampingFactor;
          }
          if (rotateOrShearX) {
            state.rotateVelocity -= ((ax * sin + ay * cos) * h +
                                     state.rotateOffset * strengthTerm) *
                                    massTerm;
            state.rotateOffset += state.rotateVelocity * step;
            state.rotateVelocity *= dampingFactor;
            if (a + 1e-12 < step)
              break;
            const auto r = state.rotateOffset * rotateMix + angle;
            cos = std::cos(r);
            sin = std::sin(r);
          } else if (a + 1e-12 < step)
            break;
        }
        state.rotateLag = state.rotateOffset - rs;
        state.scaleLag = state.scaleOffset - ss;
      }
      z = std::max(0., 1 - a / step);
    }

    state.remaining = a;

    if (rotateOrShearX) {
      const auto offset = (state.rotateOffset - state.rotateLag * z) * mix;
      applyRotation(offset * data.rotate);
      if (data.shearX > 0) {

        applyRotation(offset * data.shearX);
      }
    }
    if (useScaleX) {
      auto s = 1 + (state.scaleOffset - state.scaleLag * z) * mix * data.scaleX;
      if (data.scaleYMode == 2) {

        const auto abs = std::abs(s);
        s = abs >= 0.7 ? 1 / abs : 4 - 3.67347 * abs;
      }
      pose[boneIndex][3] *= s;
      if (data.scaleYMode != 0)
        pose[boneIndex][4] *= s;
      fkFrom(boneIndex);
    }

    state.cx = world[boneIndex].x;
    state.cy = world[boneIndex].y;
    state.tx = boneLength * world[boneIndex].a;
    state.ty = boneLength * world[boneIndex].b;
  }
  ConstraintParams sampleConstraint(size_t index) {
    auto params = constraints[index].params;
    if (!active)
      return params;
    const auto &timeline = active->constraintTimelines[index];
    if (t >= physicsLastTime - 1e-9 && !timeline.resets.empty()) {
      auto reset =
          std::upper_bound(timeline.resets.begin(), timeline.resets.end(),
                           physicsLastTime + 1e-9);
      if (reset != timeline.resets.end() && *reset <= t + 1e-9)
        physics[index] = {};
    }
    for (const auto &track : timeline.tracks) {
      if (track.sampler.keys.front().t > t + 1e-10)
        continue;
      Pose value{};
      track.sampler.sample(t, value);
      params.*track.member = value[2];
    }
    return params;
  }

  void loadConstraintTimelines(Clip &clip, const J &anim, const J &source) {
    clip.constraintTimelines.resize(constraints.size());
    auto addTrack = [](ConstraintTimeline &dst, const J &track,
                       const ParameterField &field) {
      if (!track.contains(field.name) || track.at(field.name).empty())
        return;
      const auto &frames = track.at(field.name);
      ParameterTrack channel{field.member, {0, 2, {}}};
      channel.sampler.keys.reserve(frames.size());
      for (const auto &frame : frames) {
        Key key{frame.at("time"), frame.at("value"), 0, readCurve(frame)};
        check(channel.sampler.keys.empty() ||
                  key.t >= channel.sampler.keys.back().t,
              "unsorted constraint keys");
        channel.sampler.keys.push_back(key);
      }
      dst.tracks.push_back(std::move(channel));
    };
    // Append channels in overwrite order: generic constraints, type-specific
    // tracks, then enabled global physics channels.
    int ikOrdinal = 0, physicsOrdinal = 0;
    for (size_t i = 0; i < constraints.size(); ++i) {
      auto &dst = clip.constraintTimelines[i];
      if (anim.contains("constraints"))
        for (const auto &track : anim.at("constraints"))
          if (track.value("constraintIndex", -1) == int(i))
            for (const auto &field : constraintFields)
              addTrack(dst, track, field);
      if (constraints[i].type == ConstraintType::Ik) {
        const int ordinal = ikOrdinal++;
        if (anim.contains("iks"))
          for (const auto &track : anim.at("iks"))
            if (track.value("ikIndex", -1) == ordinal)
              addTrack(dst, track, {"mix", &ConstraintParams::mix});
      } else if (constraints[i].type == ConstraintType::Physics) {
        const int ordinal = physicsOrdinal++;
        if (anim.contains("physics"))
          for (const auto &track : anim.at("physics"))
            if (track.value("physicsIndex", -1) == ordinal) {
              if (track.contains("reset"))
                for (double reset : track.at("reset"))
                  dst.resets.push_back(reset);
              for (const auto &field : physicsFields)
                addTrack(dst, track, field);
            }
        std::sort(dst.resets.begin(), dst.resets.end());
        if (anim.contains("physicsGlobal"))
          for (const auto &field : physicsFields)
            if (source.at(i).value(std::string(field.name) + "Global", false))
              addTrack(dst, anim.at("physicsGlobal"), field);
      }
    }
  }
  void solve() {
    constexpr double rad = 3.141592653589793 / 180;
    for (size_t stateIndex : constraintOrder) {
      const auto &c = constraints[stateIndex];
      if (!c.enabled)
        continue;
      const auto type = c.type;
      int target = c.target;
      if (type == ConstraintType::Physics) {
        if (!runtimePhysics)
          continue;
        const auto &chain = c.bones;
        if (chain.empty() || chain[0] < 0 || size_t(chain[0]) >= world.size())
          continue;
        int i = chain[0];
        auto &st = physics[stateIndex];
        if (physicsReset)
          st = {};
        stepPhysics(c, sampleConstraint(stateIndex), st, i);
        continue;
      }
      if (!runtimeIK)
        continue;
      if (target < 0 || size_t(target) >= world.size())
        continue;
      const auto &chain = c.bones;
      bool valid = true;
      for (int i : chain)
        if (i < 0 || size_t(i) >= world.size())
          valid = false;
      if (!valid || chain.empty())
        continue;
      const auto params = sampleConstraint(stateIndex);
      if (type == ConstraintType::Ik) {
        double mix = params.mix;
        if (mix <= 0)
          continue;
        if (chain.size() == 2) {
          int a = chain[0], b = chain[1];
          auto p = world[a], q = world[b], goal = world[target];
          double l1 = c.useBoneLength ? lengths[a] * std::hypot(p.a, p.b)
                                      : std::hypot(q.x - p.x, q.y - p.y);
          double l2 = lengths[b] * std::hypot(q.a, q.b),
                 dist = std::hypot(goal.x - p.x, goal.y - p.y);
          if (l1 < 1e-6 || l2 < 1e-6 || dist < 1e-6)
            continue;
          dist = std::min(dist, l1 + l2);
          double cosA = std::clamp(
              (l1 * l1 + dist * dist - l2 * l2) / (2 * l1 * dist), -1., 1.);
          rotate(a,
                 (std::atan2(goal.y - p.y, goal.x - p.x) +
                  (c.bendSign >= 0 ? 1 : -1) * std::acos(cosA)) /
                     rad,
                 mix);
          fkFrom(a);
          q = world[b];
          rotate(b, std::atan2(goal.y - q.y, goal.x - q.x) / rad, mix);
          fkFrom(b);
        } else {
          int end = chain.back();
          for (int iter = 0; iter < 5; iter++)
            for (auto it = chain.rbegin(); it != chain.rend(); ++it) {
              int i = *it;
              auto p = world[i];
              auto tip = world[end].apply({lengths[end], 0});
              auto goal = world[target];
              if (std::hypot(tip.x - p.x, tip.y - p.y) < 1e-6 ||
                  std::hypot(goal.x - p.x, goal.y - p.y) < 1e-6)
                continue;
              double angle = std::atan2(goal.y - p.y, goal.x - p.x) -
                             std::atan2(tip.y - p.y, tip.x - p.x);
              pose[i][2] += angle / rad * mix;
              fkFrom(i);
            }
        }
      } else if (type == ConstraintType::Path) {
        std::vector<Point> pts{{world[target].x, world[target].y}};
        for (int i : chain)
          pts.push_back({world[i].x, world[i].y});
        double total = 0;
        std::vector<double> seg;
        for (size_t k = 1; k < pts.size(); k++) {
          double l =
              std::hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y);
          seg.push_back(l);
          total += l;
        }
        if (total < 1e-6)
          continue;
        for (size_t k = 0; k < chain.size(); k++) {
          double d = params.position + params.spacing * k;
          if (c.percentSpacing)
            d *= total;
          if (d < 0 || d > total)
            continue;
          for (size_t n = 0; n < seg.size(); n++) {
            if (d > seg[n]) {
              d -= seg[n];
              continue;
            }
            double f = seg[n] > 1e-6 ? d / seg[n] : 0;
            auto a = pts[n], b = pts[n + 1];
            int i = chain[k];
            auto cur = world[i];
            double m = params.translateMix;
            place(i, cur.x + (a.x + (b.x - a.x) * f - cur.x) * m,
                  cur.y + (a.y + (b.y - a.y) * f - cur.y) * m);
            fkFrom(i);
            rotate(i, std::atan2(b.y - a.y, b.x - a.x) / rad, params.rotateMix);
            fkFrom(i);
            break;
          }
        }
      } else if (type == ConstraintType::Transform) {
        const bool local = c.local, relative = c.relative;
        auto tw = world[target], sw = setupWorld[target];
        auto angle = [&](Matrix m) { return std::atan2(m.b, m.a) / rad; };
        auto sx = [](Matrix m) { return std::hypot(m.a, m.b); };
        auto sy = [](Matrix m) { return std::hypot(m.c, m.d); };
        double rotation = local ? pose[target][2] : angle(tw);
        double baseRotation = local ? setup[target][2] : angle(sw);
        double tx = local ? pose[target][0] : tw.x,
               ty = local ? pose[target][1] : tw.y;
        double bx = local ? setup[target][0] : sw.x,
               by = local ? setup[target][1] : sw.y;
        double xScale = local ? pose[target][3] : sx(tw),
               yScale = local ? pose[target][4] : sy(tw);
        double baseXScale =
            local ? setup[target][3]
                  : std::copysign(sx(sw), sw.a * sw.d - sw.b * sw.c);
        double baseYScale = local ? setup[target][4] : sy(sw);
        double shear = local ? pose[target][6]
                             : std::atan2(tw.d, tw.c) / rad - angle(tw) - 90;
        double reflect = local || tw.a * tw.d - tw.b * tw.c > 0 ? 1 : -1;
        double ox = params.offsetX, oy = params.offsetY;
        Point offset =
            local ? Point{ox, oy}
                  : Point{tw.a * ox + tw.c * oy, tw.b * ox + tw.d * oy};
        for (int i : chain) {
          double mix = params.mixRotate;
          if (c.rotateEnabled && mix > 0) {
            double wanted =
                relative ? angle(world[i]) + rotation - baseRotation : rotation;
            rotate(i, wanted + params.offsetRotate * reflect, mix);
            fkFrom(i);
          }
          double mx = params.mixScaleX, my = params.mixScaleY;
          if (c.scaleEnabled && (mx > 0 || my > 0)) {
            double x = sx(world[i]), y = sy(world[i]);
            double dx = (relative ? x + xScale - baseXScale : xScale) +
                        params.offsetScaleX;
            double dy = (relative ? y + yScale - baseYScale : yScale) +
                        params.offsetScaleY;
            if (x > 1e-8)
              pose[i][3] *= 1 + (dx / x - 1) * mx;
            if (y > 1e-8)
              pose[i][4] *= 1 + (dy / y - 1) * my;
            fkFrom(i);
            double mixShear = params.mixShearY;
            if (mixShear > 0) {
              double wanted =
                  relative ? pose[i][6] + shear - setup[target][6] : shear;
              wanted += params.offsetShearY * reflect;
              pose[i][6] +=
                  std::remainder(wanted - pose[i][6], 360.) * mixShear;
              fkFrom(i);
            }
          }
          mx = params.mixX;
          my = params.mixY;
          if (c.translateEnabled && (mx > 0 || my > 0)) {
            if (local) {
              pose[i][0] +=
                  ((relative ? tx - bx : tx) + offset.x - pose[i][0]) * mx;
              pose[i][1] +=
                  ((relative ? ty - by : ty) + offset.y - pose[i][1]) * my;
            } else {
              auto cur = world[i];
              double x = relative ? cur.x + tx - bx : tx,
                     y = relative ? cur.y + ty - by : ty;
              place(i, cur.x + (x + offset.x - cur.x) * mx,
                    cur.y + (y + offset.y - cur.y) * my);
            }
            fkFrom(i);
          }
        }
      }
    }
  }
  int attachmentIndex(size_t slot, const std::string &name,
                      int fallback = -1) const {
    if (slot >= attachmentNames.size())
      return fallback;
    const auto &names = attachmentNames[slot];
    auto exact = std::find(names.begin(), names.end(), name);
    if (exact != names.end())
      return int(exact - names.begin());
    for (size_t i = 0; i < names.size(); ++i) {
      auto slash = names[i].rfind('/');
      if (slash != std::string::npos &&
          names[i].compare(slash + 1, std::string::npos, name) == 0)
        return int(i);
    }
    return fallback;
  }
  void updatePart(size_t i, Draw &dest) {
    auto &part = parts[i];
    for (size_t c = 0; c < dest.color.size(); ++c)
      dest.color[c] = frameColors[part.slotIndex][c] * attachmentColors[i][c];
    auto rigid = world[part.bone] * part.local;
    bool hasDeform = false;
    if (active)
      for (const auto &deform : active->deforms[part.slotIndex]) {
        if ((!deform.attachment.empty() &&
             attachmentIndex(part.slotIndex, deform.attachment) !=
                 part.displayIndex) ||
            (!deform.skin.empty() &&
             std::find(activeSkins.begin(), activeSkins.end(), deform.skin) ==
                 activeSkins.end()))
          continue;
        auto next = afterTime(deform.frames, t);
        if (next == deform.frames.begin())
          continue;
        const auto &a = *std::prev(next);
        const auto &b = next == deform.frames.end() ? a : *next;
        if (a.offsets.empty() && b.offsets.empty())
          continue;
        deformScratch.assign(part.points.size(), Point{});
        hasDeform = true;
        const double f =
            next == deform.frames.end()
                ? 0
                : a.curve.sample(b.t > a.t ? (t - a.t) / (b.t - a.t) : 1.);
        auto add = [&](const DeformFrame &frame, double factor) {
          if (factor == 0 || frame.start >= deformScratch.size())
            return;
          auto count = std::min(frame.offsets.size(),
                                deformScratch.size() - frame.start);
          for (size_t k = 0; k < count; ++k) {
            auto &out = deformScratch[frame.start + k];
            out.x += frame.offsets[k].x * factor;
            out.y += frame.offsets[k].y * factor;
          }
        };
        add(a, 1 - f);
        add(b, f);
      }
    for (size_t k = 0; k < part.points.size(); k++) {
      const Point delta = hasDeform ? deformScratch[k] : Point{};
      Point q{};
      double sum = 0;
      for (auto &w : part.weights[k]) {
        auto local = w.local;
        size_t o = size_t(w.bone) * 16;
        if ((delta.x != 0 || delta.y != 0) && !part.boneSpace &&
            o + 5 < bindposes.size()) {
          local.x += bindposes[o] * delta.x + bindposes[o + 4] * delta.y;
          local.y += bindposes[o + 1] * delta.x + bindposes[o + 5] * delta.y;
        } else if (part.boneSpace) {
          local.x += delta.x;
          local.y += delta.y;
        }
        auto v = world[w.bone].apply(local);
        q.x += v.x * w.weight;
        q.y += v.y * w.weight;
        sum += w.weight;
      }
      if (sum > 1e-6) {
        q.x /= sum;
        q.y /= sum;
      } else
        q = rigid.apply(
            {part.points[k].x + delta.x, part.points[k].y + delta.y});
      auto &v = dest.vertices[k];
      v.x = q.x * ppu;
      v.y = q.y * ppu;
    }
  }
  void update(bool geometry = true, bool forward = false) {
    pose = setup;
    if (active)
      for (auto &track : active->tracks)
        track.sample(t, pose[track.bone]);
    if (fadeDuration > 0 && fadePose.size() == pose.size()) {
      double f = std::clamp(fadeElapsed / fadeDuration, 0., 1.);
      for (size_t i = 0; i < pose.size(); i++)
        for (size_t k = 0; k < 7; k++) {
          double diff = pose[i][k] - fadePose[i][k];
          pose[i][k] = fadePose[i][k] + diff * f;
        }
      if (f >= 1)
        fadeDuration = 0;
    }
    if (geometry)
      mixedPose = pose;
    fk();
    solve();
    physicsLastTime = t;
    physicsReset = false;
    physicsDelta = 0;
    if (geometry)
      composeDraws(forward);
  }
  void composeDraws(bool forward) {
    frameDisplay = defaultDisplay;
    frameColors = slotColors;
    auto &display = frameDisplay;
    auto &order = frameOrder;
    order.clear();
    for (size_t i = 0; i < slotNames.size(); i++)
      order.push_back(int(i));
    if (active) {
      for (size_t slot = 0; slot < display.size(); ++slot)
        for (const auto &track : active->slots[slot]) {
          auto colorNext = afterTime(track.colors, t);
          if (colorNext != track.colors.begin()) {
            const auto &a = *std::prev(colorNext);
            const auto &b = colorNext == track.colors.end() ? a : *colorNext;
            double f = colorNext == track.colors.end()
                           ? 0
                           : a.curve.sample(b.t > a.t ? (t - a.t) / (b.t - a.t) : 1.);
            for (size_t c = 0; c < 4; ++c)
              frameColors[slot][c] = float(a.color[c] + (b.color[c] - a.color[c]) * f);
          }
          auto next = afterTime(track.displays, t);
          if (next == track.displays.begin())
            continue;
          const auto &key = *std::prev(next);
          display[slot] =
              key.attachment.empty()
                  ? key.index
                  : attachmentIndex(slot, key.attachment, key.index);
        }
      auto frame = afterTime(active->drawOrder, t);
      if (frame != active->drawOrder.begin())
        order = std::prev(frame)->order;
    }
    if (fadeDuration > 0 && fadeColors.size() == frameColors.size()) {
      double f = std::clamp(fadeElapsed / fadeDuration, 0., 1.);
      for (size_t i = 0; i < frameColors.size(); ++i)
        for (size_t c = 0; c < 4; ++c)
          frameColors[i][c] = float(fadeColors[i][c] + (frameColors[i][c] - fadeColors[i][c]) * f);
      if (f < .5) {
        display = fadeDisplay;
        order = fadeOrder;
      }
    }
    for (size_t i = 0; i < display.size(); ++i)
      if (i < displayOverrides.size() && displayOverrides[i] != -2)
        display[i] = displayOverrides[i];
    size_t visibleCount = 0;
    constexpr size_t dynamicSource = size_t(-1);
    const std::vector<Vertex> *mask = nullptr;
    bool inverse = false;
    std::string endSlot;
    auto nextDraw = [&]() -> Draw & {
      if (visibleCount == visibleDraws.size()) {
        visibleDraws.emplace_back();
        drawSources.push_back(dynamicSource);
      }
      return visibleDraws[visibleCount++];
    };
    auto appendDynamic = [&](Draw &&draw) {
      if (!draw.indices.empty()) {
        nextDraw() = std::move(draw);
        drawSources[visibleCount - 1] = dynamicSource;
      }
    };
    for (int si : order) {
      if (!endSlot.empty() && slotNames[si] == endSlot) {
        mask = nullptr;
        endSlot.clear();
      }
      if (defaultVisible[si] && !hiddenSlots[si])
        for (size_t k = 0; k < parts.size(); k++)
          if (parts[k].slotIndex == si &&
              parts[k].displayIndex == display[si]) {
            auto &part = parts[k];
            if (part.clipping) {
              if (!mask) {
                updatePart(k, output[k]);
                if (validMask(output[k].vertices)) {
                  mask = &output[k].vertices;
                  inverse = part.inverse;
                  endSlot = part.clipEnd;
                }
              }
              continue;
            }
            if (!part.child) {
              if (output[k].indices.empty())
                continue;
              if (mask && !mask->empty()) {
                updatePart(k, output[k]);
                appendDynamic(clipDraw(output[k], *mask, inverse));
              } else {
                auto &draw = nextDraw();
                auto &source = drawSources[visibleCount - 1];
                if (source != k) {
                  draw = output[k];
                  source = k;
                }
                updatePart(k, draw);
              }
              continue;
            }
            updatePart(k, output[k]);
            std::string animation = part.childAnimation;
            double offset = part.childOffset, speed = part.childSpeed,
                   keyTime = 0;
            int loops = part.childLoops;
            if (active)
              for (const auto &track : active->slots[si]) {
                auto next = afterTime(track.children, t);
                if (next == track.children.begin())
                  continue;
                const auto &key = *std::prev(next);
                animation = key.animation;
                offset = key.offset;
                speed = key.speed;
                loops = key.loops;
                keyTime = key.t;
              }
            double localTime = (loops <= 0 ? elapsed : t) - keyTime;
            bool sameAnimation = part.child->s->active &&
                                 part.child->s->active->name == animation;
            if (animation.empty()) {
              part.child->s->active = nullptr;
              // No selected child animation displays the setup pose.
            } else if (!part.child->s->active ||
                       part.child->s->active->name != animation) {
              const auto &clips = part.child->s->clips;
              auto next = std::find_if(
                  clips.begin(), clips.end(),
                  [&](const Clip &clip) { return clip.name == animation; });
              part.child->s->active = next == clips.end() ? nullptr : &*next;
            }
            part.child->s->loop = loops <= 0;
            double duration =
                part.child->s->active ? part.child->s->active->duration : 0;
            double clock = 0;
            if (duration > 0) {
              if (loops <= 0) {
                double start = std::fmod(offset, duration);
                if (start < 0)
                  start += duration;
                double span = duration - start;
                if (span > 1e-6) {
                  double wrapped = std::fmod(localTime * speed, span);
                  clock = start + (wrapped < 0 ? wrapped + span : wrapped);
                }
              } else {
                clock = std::clamp(localTime * speed + offset, 0.,
                                   duration * loops);
                if (clock >= duration * loops)
                  clock = duration;
                else
                  clock = std::fmod(clock, duration);
              }
            }
            part.child->seekClock(clock, loops <= 0 ? localTime * speed + offset
                                                    : clock,
                                  forward && sameAnimation && loops <= 0);
            auto m = world[part.bone] * part.local;
            for (auto d : part.child->draws()) {
              for (auto &v : d.vertices) {
                auto p = m.apply(
                    {v.x / part.child->s->ppu, v.y / part.child->s->ppu});
                v.x = p.x * ppu;
                v.y = p.y * ppu;
              }
              d.id = output[k].id + "/" + d.id;
              for (int c = 0; c < 4; c++)
                d.color[c] *= output[k].color[c];
              if (mask && !mask->empty())
                appendDynamic(clipDraw(d, *mask, inverse));
              else
                appendDynamic(std::move(d));
            }
          }
    }
    visibleDraws.resize(visibleCount);
    drawSources.resize(visibleCount);
  }
  void loadTimelines(Clip &clip, const J &anim) const {
    auto sortFrames = [](auto &frames) {
      std::stable_sort(frames.begin(), frames.end(),
                       [](const auto &a, const auto &b) { return a.t < b.t; });
    };
    clip.slots.resize(slotNames.size());
    clip.deforms.resize(slotNames.size());
    for (const auto &track : anim.value("slots", J::array())) {
      size_t si = track.at("slotIndex");
      if (si >= clip.slots.size())
        continue;
      SlotTrack slot;
      for (const auto &frame : track.value("color", J::array())) {
        ColorFrame key{frame.at("time"), readCurve(frame), {}};
        const auto &v = frame.at("value");
        for (size_t c = 0; c < key.color.size(); ++c)
          key.color[c] = v.is_array()
                             ? v.at(c).get<double>()
                             : v.at(std::string(1, "rgba"[c])).get<double>();
        slot.colors.push_back(key);
      }
      auto names = track.value("displayAttachment", J::array());
      size_t i = 0;
      for (const auto &frame : track.value("displayIndex", J::array())) {
        slot.displays.push_back({frame.at("time"), frame.at("value"),
                                 i < names.size() && names.at(i).is_string()
                                     ? names.at(i).get<std::string>()
                                     : std::string{}});
        ++i;
      }
      // Older exports can contain a visible timeline. Merge it into display keys.
      auto originalDisplays = slot.displays;
      sortFrames(originalDisplays);
      auto visible = track.value("visible", J::array());
      std::stable_sort(visible.begin(), visible.end(), [](const J &a, const J &b) {
        return a.at("time").get<double>() < b.at("time").get<double>();
      });
      for (const auto &frame : visible) {
        double time = frame.at("time");
        DisplayFrame key{time, -1, {}};
        if (frame.at("value").get<int>() > 0) {
          auto next = afterTime(originalDisplays, time + 1e-6);
          if (next != originalDisplays.begin()) {
            key = *std::prev(next);
            key.t = time;
          } else {
            key.index = defaultDisplay[si];
            key.attachment = slotSetupNames[si];
          }
        }
        auto existing = std::find_if(slot.displays.begin(), slot.displays.end(),
                                     [&](const DisplayFrame &d) { return std::abs(d.t - time) < 1e-4; });
        if (existing == slot.displays.end())
          slot.displays.push_back(key);
        else
          *existing = key;
      }
      for (const auto &frame : track.value("subArmature", J::array()))
        slot.children.push_back(
            {frame.at("time"), frame.value("animation", std::string{}),
             frame.value("offset", 0.), frame.value("speed", 1.),
             frame.value("playTimes", 0)});
      sortFrames(slot.colors);
      sortFrames(slot.displays);
      sortFrames(slot.children);
      clip.slots[si].push_back(std::move(slot));
    }
    for (const auto &track : anim.value("deforms", J::array())) {
      size_t si = track.at("slotIndex");
      check(si < clip.deforms.size(), "invalid deform slot");
      Deform deform{
          track.at("attachmentName"), track.value("skin", std::string{}), {}};
      for (const auto &frame : track.at("frames")) {
        const auto &values = frame.at("offsets");
        DeformFrame key{frame.at("time"),
                        readCurve(frame),
                        size_t(std::max(0, frame.value("vertexOffset", 0))),
                        {}};
        key.offsets.reserve(values.size() / 2);
        for (size_t k = 0; k + 1 < values.size(); k += 2)
          key.offsets.push_back({values.at(k), values.at(k + 1)});
        deform.frames.push_back(std::move(key));
      }
      sortFrames(deform.frames);
      clip.deforms[si].push_back(std::move(deform));
    }
    for (const auto &frame : anim.value("drawOrder", J::array())) {
      OrderFrame key{frame.at("time"), {}};
      std::vector<bool> seen(slotNames.size());
      auto add = [&](int slot) {
        if (size_t(slot) >= seen.size() || seen[slot])
          return;
        seen[slot] = true;
        key.order.push_back(slot);
      };
      for (int slot : frame.at("order"))
        add(slot);
      for (size_t slot = 0; slot < seen.size(); ++slot)
        add(int(slot));
      clip.drawOrder.push_back(std::move(key));
    }
    for (const auto &event : anim.value("events", J::array()))
      clip.events.push_back({event.at("time"),
                             {event.at("name"), event.value("stringParam", std::string{}),
                              event.value("intParam", 0), event.value("floatParam", 0.),
                              event.at("time").get<double>()}});
    sortFrames(clip.drawOrder);
    sortFrames(clip.events);
  }
  void load(const J &j) {
    int ver = j.at("version");
    check(j.at("format") == "hao2d-ske" && ver >= 1 && ver <= 3 &&
              atlas->at("format") == "hao2d-atlas" && atlas->at("version") == 1,
          "invalid Hao2D format");
    ppu = j.value("ppu", 100.0);
    check(ppu > 0, "invalid ppu");
    for (auto &b : j.at("bones")) {
      int parent = b.at("parentIndex");
      check(parent >= -1 && parent < int(setup.size()), "invalid bone order");
      parents.push_back(parent);
      inheritRotation.push_back(b.value("inheritRotation", true));
      inheritScale.push_back(b.value("inheritScale", true));
      lengths.push_back(b.value("length", 0.));
      auto &p = b.at("localPosition");
      auto &scale = b.at("localScale");
      auto &h = b.at("localShear");
      setup.push_back({p.at(0), p.at(1), b.at("rotation"), scale.at(0),
                       scale.at(1), h.at(0), h.at(1)});
    }
    world.resize(setup.size());
    children.resize(setup.size());
    fkScratch.reserve(setup.size());
    for (size_t i = 0; i < parents.size(); ++i)
      if (parents[i] >= 0)
        children[parents[i]].push_back(i);
    bindposes = j.value("bindposes", std::vector<double>{});
    const auto constraintJson = j.value("constraints", J::array());
    for (const auto &item : constraintJson) {
      Constraint c;
      auto type = item.value("type", std::string{});
      if (type == "ik")
        c.type = ConstraintType::Ik;
      else if (type == "transform")
        c.type = ConstraintType::Transform;
      else if (type == "path")
        c.type = ConstraintType::Path;
      else if (type == "physics")
        c.type = ConstraintType::Physics;
      for (const auto &field : constraintFields)
        c.params.*field.member = item.value(field.name, c.params.*field.member);
      for (const auto &field : physicsFields)
        c.params.*field.member = item.value(field.name, c.params.*field.member);
      c.bones = item.value("boneIndices", std::vector<int>{});
      c.target = item.value("targetBoneIndex", c.target);
      c.order = item.value("order", c.order);
      c.bendSign = item.value("bendSign", c.bendSign);
      c.scaleYMode = item.value("scaleYMode", c.scaleYMode);
      c.enabled = item.value("enabled", c.enabled);
      c.useBoneLength = item.value("useBoneLength", c.useBoneLength);
      c.local = item.value("local", c.local);
      c.relative = item.value("relative", c.relative);
      c.x = item.value("x", c.x);
      c.y = item.value("y", c.y);
      c.rotate = item.value("rotate", c.rotate);
      c.scaleX = item.value("scaleX", c.scaleX);
      c.shearX = item.value("shearX", c.shearX);
      c.step = item.value("step", c.step);
      c.limit = item.value("limit", c.limit);
      c.percentSpacing = item.value("spacingMode", std::string{}) == "percent";
      auto mode = item.value("inherit", std::string{});
      c.translateEnabled = mode != "onlyTranslation";
      c.rotateEnabled = c.translateEnabled && mode != "noRotationOrReflection";
      c.scaleEnabled = c.translateEnabled && mode != "noScale" &&
                       mode != "noScaleOrReflection";
      constraints.push_back(std::move(c));
    }
    runtimeIK = j.value("runtimeIK", true);
    runtimePhysics = j.value("runtimePhysics", true);
    windX = j.value("windX", 1.);
    windY = j.value("windY", 0.);
    gravityX = j.value("gravityX", 0.);
    gravityY = j.value("gravityY", 1.);
    physics.resize(constraints.size());
    pose = setup;
    fk();
    setupWorld = world;
    for (size_t i = 0; i < constraints.size(); i++)
      constraintOrder.push_back(i);
    std::stable_sort(constraintOrder.begin(), constraintOrder.end(),
                     [&](size_t a, size_t b) {
                       auto &lhs = constraints.at(a), &rhs = constraints.at(b);
                       bool lp = lhs.type == ConstraintType::Physics,
                            rp = rhs.type == ConstraintType::Physics;
                       if (lp != rp)
                         return !lp;
                       if (lp)
                         return false;
                       if (lhs.order != rhs.order)
                         return lhs.order < rhs.order;
                       return lhs.type < rhs.type;
                     });
    for (auto &slot : j.at("slots")) {
      slotNames.push_back(slot.at("name"));
      slotSetupNames.push_back(slot.value("setupAttachment", std::string{}));
      defaultDisplay.push_back(slot.value("defaultDisplayIndex", -1));
      defaultVisible.push_back(slot.value("visible", true));
      Color color{};
      for (size_t c = 0; c < 4; ++c)
        color[c] = slot.at("color").at(c).get<float>();
      slotColors.push_back(color);
    }
    for (auto &anim : j.at("animations")) {
      Clip clip;
      clip.name = anim.at("name");
      double last = 0;
      auto consider = [&](const J &value) {
        if (value.is_array())
          for (const auto &frame : value) {
            if (frame.is_number())
              last = std::max(last, frame.get<double>());
            else if (frame.is_object() && frame.contains("time"))
              last = std::max(last, frame.at("time").get<double>());
          }
      };
      for (const char *field : {"bones", "slots", "deforms", "iks", "constraints", "physics"}) {
        if (!anim.contains(field) || !anim.at(field).is_array())
          continue;
        for (const auto &track : anim.at(field))
          for (auto it = track.begin(); it != track.end(); ++it)
            if (it.value().is_array() && it.key() != "displayAttachment")
              consider(it.value());
      }
      if (anim.contains("physicsGlobal"))
        for (auto it = anim.at("physicsGlobal").begin(); it != anim.at("physicsGlobal").end(); ++it)
          consider(it.value());
      consider(anim.value("drawOrder", J::array()));
      consider(anim.value("events", J::array()));
      clip.duration = last > 0 ? last : anim.value("duration", 1.);
      if (clip.duration <= 0)
        clip.duration = 1.;
      loadTimelines(clip, anim);
      loadConstraintTimelines(clip, anim, constraintJson);
      for (auto &bone : anim.at("bones")) {
        size_t i = bone.at("boneIndex");
        check(i < setup.size(), "invalid track");
        for (auto [field, offset] :
             std::initializer_list<std::pair<const char *, size_t>>{
                 {"translate", 0}, {"rotate", 2}, {"scale", 3}, {"shear", 5}}) {
          if (!bone.contains(field))
            continue;
          Track tr{i, offset, {}};
          for (auto &k : bone.at(field)) {
            auto &v = k.at("value");
            Key key{k.at("time"),
                    offset == 2 ? v.get<double>() : v.at("x").get<double>(),
                    offset == 2 ? 0 : v.at("y").get<double>(), readCurve(k)};
            check(tr.keys.empty() || key.t >= tr.keys.back().t,
                  "unsorted keys");
            tr.keys.push_back(key);
          }
          if (!tr.keys.empty())
            clip.tracks.push_back(std::move(tr));
        }
      }
      clips.push_back(std::move(clip));
    }
    displayOverrides.assign(slotNames.size(), -2);
    hiddenSlots.assign(slotNames.size(), false);
    stateDrivenSlots.resize(slotNames.size());
    for (const auto &clip : clips)
      for (size_t si = 0; si < slotNames.size(); ++si)
        for (const auto &track : clip.slots[si])
          for (const auto &key : track.displays)
            if (key.attachment.empty() && key.index < 0)
              stateDrivenSlots[si] = true;
    skinSource = {{"skins", j.at("skins")},
                  {"slots", j.at("slots")},
                  {"textureNames", j.at("textureNames")},
                  {"defaultSkinIndex", j.value("defaultSkinIndex", -1)}};
    loadParts(skinSource, j.value("defaultSkin", std::string{}));
  }
  static const J *linkedParent(const J &skins, const J &attachment,
                               const J &slotName) {
    const auto name = attachment.value("linkedMeshSkin", std::string{});
    auto source = skins.begin();
    for (auto it = skins.begin(); it != skins.end(); ++it) {
      if (!name.empty() && it->at("name") == name) {
        source = it;
        break;
      }
      if (it->at("name") == "default")
        source = it;
    }
    auto parentName = attachment.value("linkedMeshAttachment", std::string{});
    if (parentName.empty())
      parentName = attachment.at("name");
    for (const auto &slot : source->at("slots"))
      if (slot.at("slotName") == slotName)
        for (const auto &parent : slot.at("attachments"))
          if (parent.at("name") == parentName && parent.at("type") != 2)
            return &parent;
    return nullptr;
  }
  void loadParts(const J &j, const std::string &overlayName) {
    auto &skins = j.at("skins");
    attachmentNames.resize(slotNames.size());
    if (skins.empty())
      return;
    int base = j.value("defaultSkinIndex", -1);
    if (base < 0 || size_t(base) >= skins.size()) {
      base = 0;
      for (size_t i = 0; i < skins.size(); i++)
        if (skins.at(i).at("name") == "default") {
          base = int(i);
          break;
        }
    }

    const J *overlay = nullptr;
    for (auto &skin : skins)
      if (skin.at("name") == overlayName && &skin != &skins.at(base))
        overlay = &skin;
    activeSkins.push_back(skins.at(base).at("name"));
    if (overlay)
      activeSkins.push_back(overlay->at("name"));
    int si = -1;
    for (auto &slot : j.at("slots")) {
      ++si;
      const J *baseSlot = nullptr;
      J attachments = J::array();
      for (auto &ss : skins.at(base).at("slots"))
        if (ss.at("slotName") == slot.at("name")) {
          baseSlot = &ss;
          attachments = ss.at("attachments");
          break;
        }
      if (overlay)
        for (auto &ss : overlay->at("slots"))
          if (ss.at("slotName") == slot.at("name")) {
            for (auto &a : ss.at("attachments")) {
              auto found = std::find_if(
                  attachments.begin(), attachments.end(), [&](const J &item) {
                    return item.at("name") == a.at("name");
                  });
              if (found == attachments.end())
                attachments.push_back(a);
              else
                *found = a;
            }
            break;
          }
      auto &namesInSlot = attachmentNames[si];
      for (const auto &a : attachments)
        namesInSlot.push_back(a.at("name"));
      auto want = slot.value("setupAttachment", std::string{});
      if (!want.empty()) {
        defaultDisplay[si] = attachmentIndex(si, want, defaultDisplay[si]);
      } else if (!baseSlot && !attachments.empty() && defaultDisplay[si] < 0) {
        if (!stateDrivenSlots[si])
          defaultDisplay[si] = 0;
      }
      int di = -1;
      for (const auto &source : attachments) {
        ++di;
        int type = source.at("type");
        J linked;
        if (type == 2) {
          const auto *parent = linkedParent(skins, source, slot.at("name"));
          if (!parent)
            continue;
          linked = source;
          type = parent->at("type") == 1 ? 1 : 0;
          for (auto field :
               {"vertices", "weights", "triangles", "size", "ffdInBoneSpace"})
            if (parent->contains(field))
              linked[field] = parent->at(field);
          if (source.at("uvs").empty() ||
              source.at("uvs").size() != parent->at("uvs").size())
            linked["uvs"] = parent->at("uvs");
          if (source.value("textureName", std::string{}).empty())
            linked["textureName"] = parent->at("textureName");
        }
        const auto &a = linked.is_null() ? source : linked;
        if (type > 2 && type != 4 && type != 5)
          continue;
        auto &names = j.at("textureNames");
        auto it = std::find(names.begin(), names.end(), a.at("textureName"));
        size_t page = it == names.end() ? 0 : size_t(it - names.begin());
        Draw draw{};
        if (type <= 2) {
          const auto &pages = atlas->at("pages");
          if (page >= pages.size())
            continue;
          draw.image = pages.at(page).at("image");
        }
        draw.slot = slot.at("name").get<std::string>();
        const auto attachmentName = a.at("name").get<std::string>();
        draw.id = std::to_string(si) + ":" +
                  std::to_string(attachmentName.size()) + ":" + attachmentName;
        draw.blend = slot.value("blendMode", 0);
        for (int i = 0; i < 4; i++)
          draw.color[i] = slot.at("color").at(i).get<float>() *
                          a.at("color").at(i).get<float>();
        Part part{};
        part.slotIndex = si;
        part.displayIndex = di;
        part.attachment = a.at("name").get<std::string>();
        part.boneSpace = a.value("ffdInBoneSpace", false);
        part.bone = slot.at("boneIndex");
        check(size_t(part.bone) < world.size(), "invalid slot bone");
        auto &pos = a.at("position");
        auto &sc = a.at("scale");
        part.local = matrix(
            {pos.at(0), pos.at(1), a.at("rotation"), sc.at(0), sc.at(1), 0, 0});
        if (type == 4) {
          part.clipping = true;
          part.inverse = a.value("clipInverse", false);
          part.clipEnd = a.value("clipEndSlot", std::string{});
          auto &v = a.at("vertices");
          for (size_t k = 0; k + 1 < v.size(); k += 2)
            part.points.push_back({v.at(k), v.at(k + 1)});
          part.weights.resize(part.points.size());
          draw.vertices.resize(part.points.size());
          std::array<float, 4> ac{};
          for (int c = 0; c < 4; c++)
            ac[c] = a.at("color").at(c);
          attachmentColors.push_back(ac);
          parts.push_back(std::move(part));
          output.push_back(std::move(draw));
          continue;
        }
        if (type == 5) {
          auto name = a.value("subArmature", std::string{});
          auto json = resolver && !name.empty() ? resolver(name) : std::string{};
          // Missing nested resources leave this attachment invisible.
          if (json.empty())
            continue;
          part.child =
              std::unique_ptr<Player>(new Player(json, atlas, resolver));
          part.childAnimation = a.value("subAnimation", std::string{});
          part.childOffset = a.value("subOffset", 0.);
          part.childSpeed = a.value("subSpeed", 1.);
          part.childLoops = a.value("subPlayTimes", 0);
          if (!part.childAnimation.empty())
            part.child->play(part.childAnimation, part.childLoops <= 0);
          std::array<float, 4> ac{};
          for (int c = 0; c < 4; c++)
            ac[c] = a.at("color").at(c);
          attachmentColors.push_back(ac);
          parts.push_back(std::move(part));
          output.push_back(std::move(draw));
          continue;
        }
        auto &uv = a.at("uvs");
        size_t n = type ? a.at("vertices").size() / 2 : 4;
        check(uv.size() == 2 * n, "invalid UV count");
        part.weights.resize(n);
        for (size_t i = 0; i < n; i++) {
          if (type) {
            auto &v = a.at("vertices");
            part.points.push_back({v.at(i * 2), v.at(i * 2 + 1)});
            if (!a.at("weights").empty()) {
              auto &w = a.at("weights").at(i);
              for (int k = 0; k < 4; k++) {
                auto suffix = std::to_string(k);
                double weight = w.value("w" + suffix, 0.);
                if (weight <= 0)
                  continue;
                int b = w.at("b" + suffix);
                check(size_t(b) < world.size(), "invalid weight bone");
                part.weights[i].push_back(
                    {b, {w.at("lx" + suffix), w.at("ly" + suffix)}, weight});
              }
            }
          } else {
            auto off = a.value("contentOffset", std::array<double, 2>{});
            part.points.push_back(
                {off[0] + (i == 1 || i == 2 ? .5 : -.5) *
                              a.at("size").at(0).get<double>(),
                 off[1] +
                     (i >= 2 ? .5 : -.5) * a.at("size").at(1).get<double>()});
          }
          draw.vertices.push_back({0, 0, uv.at(2 * i), uv.at(2 * i + 1)});
        }
        if (type)
          draw.indices = a.at("triangles").get<std::vector<uint32_t>>();
        else
          draw.indices = {0, 1, 2, 2, 3, 0};
        check(draw.indices.size() % 3 == 0, "invalid triangles");
        for (auto index : draw.indices)
          check(index < n, "invalid vertex index");
        std::array<float, 4> ac{};
        for (int c = 0; c < 4; c++)
          ac[c] = a.at("color").at(c);
        attachmentColors.push_back(ac);
        parts.push_back(std::move(part));
        output.push_back(std::move(draw));
      }
    }
  }
};
Player::Player(const std::string &sk, const std::string &at, Resolver resolver)
    : Player(sk, std::make_shared<const Atlas>(J::parse(at)),
             std::move(resolver)) {}
Player::Player(const std::string &sk, std::shared_ptr<const Atlas> atlas,
               Resolver resolver)
    : s(new State) {
  static thread_local int depth = 0;
  struct Guard {
    int &d;
    Guard(int &d) : d(d) { ++d; }
    ~Guard() { --d; }
  };
  check(depth < 32, "nested armature cycle or depth exceeded");
  Guard guard(depth);
  s->atlas = std::move(atlas);
  s->resolver = std::move(resolver);
  s->load(J::parse(sk));
  s->update();
}
Player::~Player() = default;
Player::Player(Player &&) noexcept = default;
Player &Player::operator=(Player &&) noexcept = default;

bool Player::setSkin(const std::string &name) {
  const auto &skins = s->skinSource.at("skins");
  if (!name.empty() &&
      std::none_of(skins.begin(), skins.end(),
                   [&](const J &skin) { return skin.at("name") == name; }))
    return false;
  State next;
  next.atlas = s->atlas;
  next.resolver = s->resolver;
  next.world.resize(s->world.size());
  next.slotNames = s->slotNames;
  next.stateDrivenSlots = s->stateDrivenSlots;
  for (const auto &slot : s->skinSource.at("slots"))
    next.defaultDisplay.push_back(slot.value("defaultDisplayIndex", -1));
  next.loadParts(s->skinSource, name);
  s->parts.swap(next.parts);
  s->output.swap(next.output);
  s->attachmentColors.swap(next.attachmentColors);
  s->activeSkins.swap(next.activeSkins);
  s->attachmentNames.swap(next.attachmentNames);
  s->defaultDisplay.swap(next.defaultDisplay);
  s->visibleDraws.clear();
  s->drawSources.clear();
  const bool startEvents = s->startEvents;
  seekClock(s->t, s->elapsed);
  s->startEvents = startEvents;
  return true;
}
bool Player::setSlotDisplayIndex(const std::string &slot, int index) {
  auto it = std::find(s->slotNames.begin(), s->slotNames.end(), slot);
  if (it == s->slotNames.end()) return false;
  size_t i = size_t(it - s->slotNames.begin());
  if (index < -1 || index >= int(s->attachmentNames[i].size())) return false;
  s->displayOverrides[i] = index;
  s->update();
  return true;
}
bool Player::setSlotAttachment(const std::string &slot, const std::string &attachment) {
  auto it = std::find(s->slotNames.begin(), s->slotNames.end(), slot);
  if (it == s->slotNames.end()) return false;
  size_t i = size_t(it - s->slotNames.begin());
  auto &names = s->attachmentNames[i];
  auto found = std::find(names.begin(), names.end(), attachment);
  if (found == names.end()) return false;
  return setSlotDisplayIndex(slot, int(found - names.begin()));
}
bool Player::setSlotVisible(const std::string &slot, bool visible) {
  auto it = std::find(s->slotNames.begin(), s->slotNames.end(), slot);
  if (it == s->slotNames.end()) return false;
  s->hiddenSlots[size_t(it - s->slotNames.begin())] = !visible;
  s->update();
  return true;
}
void Player::stop() {
  s->active = nullptr;
  s->t = s->elapsed = s->fadeDuration = 0;
  s->startEvents = false;
  s->physicsReset = true;
  s->events.clear();
  s->update();
}
void Player::play(const std::string &name, bool loop) {
  for (auto &c : s->clips)
    if (c.name == name) {
      s->active = &c;
      s->loop = loop;
      seek(0);
      s->startEvents = true;
      return;
    }
  throw std::invalid_argument("unknown animation: " + name);
}
void Player::crossFade(const std::string &name, double duration, bool loop) {
  check(std::isfinite(duration) && duration >= 0, "invalid fade duration");
  if (!s->active || duration == 0) {
    play(name, loop);
    return;
  }
  auto next = std::find_if(s->clips.begin(), s->clips.end(),
                           [&](const Clip &clip) { return clip.name == name; });
  if (next == s->clips.end())
    throw std::invalid_argument("unknown animation: " + name);
  s->fadePose = s->mixedPose;
  s->fadeColors = s->frameColors;
  s->fadeDisplay = s->frameDisplay;
  s->fadeOrder = s->frameOrder;
  s->active = &*next;
  s->loop = loop;
  s->t = s->elapsed = 0;
  s->physicsReset = true;
  s->physicsLastTime = 0;
  s->startEvents = true;
  s->fadeDuration = duration;
  s->fadeElapsed = 0;
  s->update();
}
std::vector<std::string> Player::takeEvents() {
  std::vector<std::string> result;
  for (auto &event : takeEventFrames())
    result.push_back(std::move(event.name));
  return result;
}
std::vector<Event> Player::takeEventFrames() {
  std::vector<Event> result;
  result.swap(s->events);
  return result;
}
void Player::seek(double t) { seekClock(t, t); }
void Player::seekClock(double t, double elapsedTime, bool forward) {
  check(std::isfinite(t) && std::isfinite(elapsedTime), "invalid time");
  double d = s->active ? s->active->duration : 0;
  if (d <= 0)
    t = 0;
  else if (s->loop) {
    if (std::abs(t - d) < 1e-6)
      t = d;
    else if (t < 0 || t >= d) {
      t = std::fmod(t, d);
      if (t < 0)
        t += d;
    }
  } else
    t = std::clamp(t, 0., d);
  // A continuously advancing nested animation can retain its physics state.
  // Seeks, reverse playback, animation changes and wrapped clocks replay.
  double delta = t - s->t;
  double elapsedDelta = elapsedTime - s->elapsed;
  if (forward && s->active && !s->physicsReset && delta >= 0 &&
      std::abs(delta - elapsedDelta) <= 1e-9) {
    s->t = t;
    s->elapsed = elapsedTime;
    s->startEvents = false;
    s->physicsDelta = delta;
    s->update(true, true);
    return;
  }
  s->fadeDuration = 0;
  s->elapsed = elapsedTime;
  s->startEvents = false;
  s->physicsReset = true;
  s->physicsLastTime = 0;
  bool replay = s->active && s->runtimePhysics &&
                std::any_of(s->constraints.begin(), s->constraints.end(),
                            [](const Constraint &c) {
                              return c.type == ConstraintType::Physics;
                            });
  if (!replay || t <= 1e-9) {
    s->t = t;
    s->update();
    return;
  }
  s->t = 0;
  s->update(false);
  double elapsed = 0;
  while (elapsed < t - 1e-9) {
    double step = std::min(1. / 60, t - elapsed);
    elapsed += step;
    s->t = elapsed;
    s->physicsDelta = step;
    s->update(elapsed >= t - 1e-9);
  }
  s->t = t;
}
void Player::advance(double dt) {
  check(std::isfinite(dt), "invalid delta");
  double previous = s->t;
  double t = s->t + dt;
  double raw = t;
  if (s->active && dt > 0 && !s->active->events.empty()) {
    double d = s->active->duration;
    auto emit = [&](double lo, double hi) {
      const auto &events = s->active->events;
      auto first = std::upper_bound(
          events.begin(), events.end(), lo,
          [](double t, const EventFrame &e) { return t < e.t; });
      for (; first != events.end() && first->t <= hi; ++first)
        s->events.push_back(first->event);
    };
    double lo = s->startEvents ? std::nextafter(0., -1.) : previous;
    s->startEvents = false;
    if (s->loop && d > 0 && raw >= d) {
      emit(lo, d);
      double cycles = std::floor(raw / d);
      check(cycles <= 10000, "too many event loops");
      for (int i = 1; i < cycles; i++)
        emit(-1, d);
      emit(-1, std::fmod(raw, d));
    } else
      emit(lo, std::min(raw, d));
  }
  if (s->active)
    s->elapsed += dt;
  s->physicsDelta = std::max(0., dt);
  if (dt < 0)
    s->physicsReset = true;
  s->fadeElapsed += std::abs(dt);
  if (s->active && s->loop && s->active->duration > 0) {
    double d = s->active->duration;
    t = std::fmod(t, d);
    if (t < 0)
      t += d;
  }
  double d = s->active ? s->active->duration : 0;
  s->t = d > 0 ? std::clamp(t, 0., d) : 0;
  s->update(true, dt >= 0);
}
double Player::time() const { return s->t; }
double Player::duration() const { return s->active ? s->active->duration : 0; }
const std::vector<Draw> &Player::draws() const { return s->visibleDraws; }
} // namespace hao2d
