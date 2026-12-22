# Hao2D C++ 运行库

C++17 静态库，使用异常。核心只依赖随源码提供的 nlohmann/json 3.11.3（MIT）。在编辑器选择「导出运行时数据」，保留同目录下的 `*_ske.json`、`*_atlas.json` 和图集页。宿主负责读取文件和解码图片。

```sh
cmake -S runtime-cpp -B out/cpp -DHAO2D_TESTS=ON
cmake --build out/cpp
ctest --test-dir out/cpp --output-on-failure
```

在宿主的 CMake 中使用 `add_subdirectory(runtime-cpp)` 和 `target_link_libraries(my_game PRIVATE hao2d)`。

```cpp
#include <hao2d/player.hpp>
// 两个参数均为文件内容。每个角色持有一个 Player。
hao2d::Player hero(skeletonJson, atlasJson);
hero.play("idle", true);

// 每帧在更新后读取几何
hero.advance(deltaSeconds);
for (const auto& draw : hero.draws()) {
    // 通过 draw.image 查找纹理，按顺序提交 draw.vertices 和 draw.indices
}
```

位置以像素为单位，Y 向上，UV 原点在左下。构造时解析数据，播放时更新几何。暂停时停止调用 advance，定位用 seek(seconds)。非法格式或未知动画会抛出异常。宿主负责混合模式、材质和绘制顺序。

## 引擎接入

- HaoEngineCpp 引入 `<hao2d/hao_engine.hpp>`。在每个 Player 内按 `draw.id` 缓存 `hao2d::HaoGeometry g(draw)`，将 `g.geometry` 绑定到 Mesh，按 draw.color 设置材质颜色与透明度。每帧调用 `g.update(draw)`。换装或裁剪导致拓扑变化时，适配器会同步 UV、索引和顶点缓冲。纹理和材质按每个 Draw 更新，并按本帧的 draws() 顺序提交。Draw 引用只在下一次播放器更新前有效。可参考 [测试](tests/hao_engine.cpp)。
- Cocos2d-x 接口预留，尚未实现。

## 功能与限制

支持骨骼变换、蒙皮、FFD、插槽颜色和显示下标、绘制排序、骨骼交叉淡化、事件名称读取、基础皮肤切换和多边形裁剪。调用 `setSkin(name)` 切换皮肤。嵌套骨架通过构造函数的 Resolver 按骨架名返回 JSON 文本，共用父骨架图集。递归深度上限为 32。

IK、变换和折线路径约束沿用编辑器求解语义。变换约束支持局部、世界、相对模式及旋转、缩放、剪切和平移通道。物理支持平移、旋转、剪切、缩放及 scaleYMode，并采样每个约束与全局轨道。seek 从起点按 60 Hz 重放物理并处理重置帧。setSkin 将指定皮肤按附件名叠加到基底皮肤，传空字符串恢复基底。构造时使用导出文件的 defaultSkin。

逐帧测试使用编辑器的运行时序列化与 MeshBuilder，覆盖两套皮肤、连续播放和乱序定位。设置 HAO2D_UPDATE_PARITY=1 并运行 tests/runtime-cpp-parity.test.ts 可重新生成测试资源。测试比较 CPU 顶点坐标。事件接口返回事件名。播放开始后首次正向推进会派发零时刻事件，定位不会派发事件。

HaoEngineCpp 中的副本位于 `third_party/hao2d`，通过 CMake 目标 `hao2d` 链接。iOS 模板归档会合并该静态库。自行打包裸静态库时需同时链接 libhao2d.a。Cocos2d-x 接口继续预留。
