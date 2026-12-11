> **⚠️ 已归档**：本仓库已迁移至 [threeLibrary](https://github.com/lijuhong1981/threeLibrary) monorepo（packages/Picking），后续维护请移步该仓库，本仓库仅作历史留存。

# threePicking

因threejs自带的拾取只有射线检测一种方式，当场景较大，几何体数量较多时，检测性能就低下，经常导致页面卡顿。
为解决这个问题开发了这个拾取管理器，引入了基于GPU的颜色拾取与深度拾取方式，同时保留并优化了原有的射线检测方式，以提供更好的体验。

支持WebGLRenderer与WebGPURenderer。

## 支持的对象类型

- `Mesh` / `Group`（含其子对象）
- `Sprite`
- `Line` / `LineSegments2`
- `Points`
- `InstancedSpriteCollection`（[@lijuhong1981/three.instancedsprite](https://www.npmjs.com/package/@lijuhong1981/three.instancedsprite)，可拾取到具体某个实例）

### InstancedSprite 拾取

> 需额外安装 `@lijuhong1981/three.instancedsprite`（可选 peer 依赖，版本 >= 2.2.5）。

```js
import { InstancedSpriteCollection } from "@lijuhong1981/three.instancedsprite";

const collection = new InstancedSpriteCollection();
scene.add(collection);
picking.registerObject(collection); // 注册集合，拾取到具体某个实例

// 拾取
const result = await picking.pick(windowPosition, camera, scene);
if (result && result.instancedSprite) {
    console.log('拾取到的实例：', result.instancedSprite);
    console.log('所属集合：', result.root); // InstancedSpriteCollection
}
```

## 拾取模式

| 模式 | 说明 | 适用场景 |
|---|---|---|
| `PickingMode.FAST` | 纯 GPU：颜色拾取确定对象，深度拾取确定位置 | 超大场景、对位置精度要求不高 |
| `PickingMode.NORMAL`（默认） | GPU 拾取确定对象，再用射线检测精化位置 | 推荐，兼顾性能与精度 |
| `PickingMode.PRECISION` | 纯 CPU 射线检测 | 对象较少、需要最精确结果 |

### 精度说明

- GPU 拾取会在光标周围采样 3×3 个设备像素，中心像素优先；非中心像素只对 `Line` / `LineSegments2` / `Points` 放宽命中，避免普通网格/精灵的拾取范围被放大。
- `FAST` 模式下，`Sprite`（广告牌）和 `Line2` / `LineSegments2`（实例化粗线）的 `position` 可能不准确；需要精确位置时建议使用 `NORMAL`。
- `Points` 的 GPU `position` 位于点所在深度的平面上；`NORMAL` / `PRECISION` 会通过射线检测得到点的精确位置。
- 射线检测 `Points` 时，会在阈值内的多个顶点中优先选择离射线最近的那个，避免选中相邻点。

## 安装

```bash
npm install @lijuhong1981/three.picking
```

## 使用

```js
import Picking from "@lijuhong1981/three.picking";
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { WebGPURenderer, Scene, PerspectiveCamera } from "three/webgpu";

// 初始化
const renderer = new WebGPURenderer();
const scene = new Scene();
const camera = new PerspectiveCamera();
const loader = new GLTFLoader();
const picking = new Picking(renderer);
...
// 窗口尺寸变化
const onResize = () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();

    renderer.setSize(window.innerWidth, window.innerHeight);
    picking.setSize(window.innerWidth, window.innerHeight);
};
window.addEventListener('resize', onResize);
...
// 动画帧
const onAnimate = () => {
    window.requestAnimationFrame(onAnimate);
    ...
    renderer.render(scene, camera); //执行渲染
    picking.renderDebug(scene, camera); //渲染调试内容
};
...
// 注册模型
const gltf = await loader.loadAsync('xxx/xxx.gltf');
scene.add(gltf.scene);
picking.registerObject(gltf.scene);
...
// 拾取
const pickedResult = await picking.pick(windowPosition, camera, scene);
...
// 注销模型
scene.remove(gltf.scene);
picking.unregisterObject(gltf.scene);
...
// 调试
picking.debugColorPicking = true; //开启调试颜色拾取
picking.debugDepthPicking = true; //开启调试深度拾取
```

## [API文档](./API.md)
