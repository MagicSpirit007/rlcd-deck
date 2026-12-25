# BotEmotion 表情引擎与自定义皮肤扩展指南

本组件为 Waveshare `ESP32-S3-RLCD-4.2`（400×300 1-bit 单色反射屏）提供基于 **LVGL 9.5 + ThorVG** 的离线矢量表情渲染能力，支持 **39 种语义表情态 + 10 种单次叠加特效**，并内置 PSRAM 脏矩形局部刷屏优化。

## 内置开源皮肤

本仓库默认提供两套 **100% 开源、无第三方商标/IP 限制** 的单色皮肤，可在 PC 伴侣 Web 控制台或 `voice_ui` 控制指令的 `skin` 字段中直接切换：

1. **`bot_emotion`（默认 · 原创程序化几何皮肤）**
   - 轮廓与 25 组对称表情眼由开源脚本 [`tools/generate_original_geometry.py`](tools/generate_original_geometry.py) 纯数学参数化生成（圆角方屏吉祥物轮廓 + 18 种形变 + 39 态弹簧物理驱动 + 10 种粒子/涟漪/拖尾特效）。
2. **`kawaii`（单色萌系简笔皮肤）**
   - 直接使用 ThorVG 绘制圆角萌脸、高光椭圆眼、猫嘴、腮红线与实时音量侧边柱，灵感源自开源项目 `0015/lvgl_kawaii_face`，完整覆盖全部 39 态与 10 特效。

## 自定义角色与扩展自己的表情包

表情外观与弹簧状态机已解耦，你可以按需替换为自己的专属角色：

### 方式一：替换轮廓与眼睛几何数据（复用 39 态 + 10 特效引擎）

1. 编辑 [`tools/generate_original_geometry.py`](tools/generate_original_geometry.py) 中的 `build_shapes()`（身体轮廓）与 `build_eyes()`（25 组 48 点逆时针闭合眼型轮廓）。
2. 运行生成器重新输出头文件：
   ```bash
   python firmware/components/bot_emotion/tools/generate_original_geometry.py
   ```
3. 重新编译并烧录固件：
   ```bash
   cd firmware && idf.py build flash
   ```

### 方式二：新增一套独立渲染皮肤（`bot_emotion_skin_t`）

1. 在 [`include/bot_emotion.h`](include/bot_emotion.h) 的 `bot_emotion_skin_t` 枚举中添加新皮肤 ID。
2. 参考 [`rlcd_bot_emotion.cpp`](rlcd_bot_emotion.cpp) 中的 `KawaiiRenderer`，基于共享的 `320×196` PSRAM ThorVG 画布实现你的 `render(...)` 方法。
3. 在 `bot_emotion_parse_skin()` 与 `bot_emotion_step_and_pack()` 中注册分支，即可在伴侣控制台与语音会话中自由选用。
