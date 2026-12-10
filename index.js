import Check from "@lijuhong1981/jscheck/src/Check.js";
import Destroyable from "@lijuhong1981/jsdestroy/src/Destroyable.js";
import getNDCInElement from '@lijuhong1981/jsmath/src/getNDCInElement.js';
import ndcToWindowPosition from "@lijuhong1981/jsmath/src/ndcToWindowPosition.js";
import { intersectObject, intersectObjects, traverse, traverseVisible } from "@lijuhong1981/three.utils";
import { Camera, Color, DoubleSide, FloatType, FrontSide, Line, LinearFilter, LinearSRGBColorSpace, LineBasicMaterial, LineDashedMaterial, Material, Mesh, MeshBasicMaterial, Object3D, OrthographicCamera, PlaneGeometry, Points, PointsMaterial, Ray, Raycaster, RenderTarget, RGBAFormat, Scene, ShaderMaterial, Sprite, SpriteMaterial, UnsignedByteType, Vector2, Vector3, Vector4, WebGLRenderer } from "three";
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { floor, fract, modelViewProjection, vec4 } from "three/tsl";
import { Line2NodeMaterial, MeshBasicNodeMaterial, NodeMaterial, QuadMesh, WebGPURenderer } from "three/webgpu";

const scratchVector2 = new Vector2(),
    scratchVector3 = new Vector3(),
    scratchWindowPosition = new Vector3();

/**
 * GPU拾取采样区域边长（drawing-buffer像素，必须为奇数）。
 * 线/点等细图元在单像素采样下容易漏检，用一个小邻域提高命中率：
 * 中心像素优先；非中心像素只接受线/点类对象，避免放大普通网格的拾取范围。
 * @ignore
*/
const PickSampleSize = 3;

/**
 * 拾取模式枚举
 * @enum {string} PickingMode
 * @property {string} FAST - 快速拾取，即GPU拾取，基于颜色和深度渲染结果
 * @property {string} PRECISION - 精确拾取，即CPU拾取，基于射线检测
 * @property {string} NORMAL - 常规拾取，结合快速拾取和精确拾取，先快速拾取模型再对模型进行精确拾取
*/
const PickingMode = Object.freeze({
    FAST: 'fast',
    PRECISION: 'precision',
    NORMAL: 'normal',
});
/**
 * 拾取目标类型枚举
 * @enum {string} PickTargetType
 * @property {string} ALL - 所有类型
 * @property {string} OBJECT - 只拾取对象
 * @property {string} POSITION - 只拾取位置
*/
const PickTargetType = Object.freeze({
    ALL: 'all',
    OBJECT: 'object',
    POSITION: 'position',
});
/**
 * 拾取结果对象类型定义
 * @typedef {object} PickedResult
 * @property {Vector3} [point] - 射线检测返回的点在世界坐标系中的位置。
 * @property {Vector3} [position] - 拾取到的世界坐标位置。
 * @property {Object3D} [object] - 拾取到的对象实例。
 * @property {Object3D} [root] - 拾取对象所属的根对象实例，即调用registerObject方法时注册的对象。
 * @property {Mesh} [mesh] - 拾取到的网格对象实例。
 * @property {Sprite} [sprite] - 拾取到的精灵对象实例。
 * @property {InstancedSprite} [instancedSprite] - 拾取到的实例化精灵对象实例。
 * @property {Points} [points] - 拾取到的点对象实例。
 * @property {Line|LineSegments2} [line] - 拾取到的线对象实例。
 * @memberof Picking
*/
/**
 * 渲染拾取结果对象类型定义
 * @typedef {object} RenderPickResult
 * @property {Object3D} [object] - 拾取到的对象实例。
 * @property {Vector3} [point] - 拾取到的点在世界坐标系中的位置。
 * @ignore
 */

// #region 深度拾取相关代码，参考了three.js的MeshDepthMaterial实现，并针对拾取场景进行了优化，确保在拾取时能正确编码和解码深度值。
// 定义常量
const PackUpscale = 256.0 / 255.0;
const UnpackDownscale = 255.0 / 256.0;
const ShiftRight8 = 1.0 / 256.0;
const Inv255 = 1.0 / 255.0;
const PackFactors = new Vector4(1.0, 256.0, 256.0 * 256.0, 256.0 * 256.0 * 256.0);
// 计算向量
// const UnpackFactors2 = new Vector2(UnpackDownscale, 1.0 / PackFactors.y);
const UnpackFactors3 = new Vector3(
    UnpackDownscale / PackFactors.x,
    UnpackDownscale / PackFactors.y,
    1.0 / PackFactors.z
);
// const UnpackFactors4 = new Vector4(
//     UnpackDownscale / PackFactors.x,
//     UnpackDownscale / PackFactors.y,
//     UnpackDownscale / PackFactors.z,
//     1.0 / PackFactors.w
// );
/**
 * 解码RGB颜色到深度值。
 * @param {Float32Array} floatBuffer
 * @param {number} [offset=0] - 像素在缓冲区中的起始下标
 * @returns {number}
 * @ignore
*/
function unpackRGBToDepth(floatBuffer, offset = 0) {
    scratchVector3.set(floatBuffer[offset], floatBuffer[offset + 1], floatBuffer[offset + 2]);
    return scratchVector3.dot(UnpackFactors3);
};
/**
 * 计算回读缓冲区的行步长（元素数）。
 * WebGL的回读是紧凑排列；WebGPU的copyTextureToBuffer按256字节对齐，行之间可能有padding。
 * 通过缓冲区长度反推：紧凑时得到 width*4，WebGPU时得到对齐后的步长。
 * @param {TypedArray} buffer
 * @param {number} width
 * @param {number} height
 * @returns {number}
 * @ignore
*/
function getBufferRowStride(buffer, width, height) {
    return height > 1 ? (buffer.length - width * 4) / (height - 1) : width * 4;
}
/**
 * 创建指定面朝向的深度材质，参考three.js的MeshDepthMaterial实现，并针对拾取场景进行了优化，确保在拾取时能正确编码和解码深度值。
 * 顶点着色器包含 batching/morph/skinning/project_vertex 标准 chunk，使InstancedMesh、骨骼动画、
 * 形变目标与BatchedMesh在深度阶段也能按最终渲染位置生成深度。
 * 按side复用少量材质实例，既保证DoubleSide/BackSide对象有正确深度，又避免为每个对象创建材质。
 * @param {number} side - 材质的渲染面朝向
 * @returns {ShaderMaterial}
 * @ignore
*/
function createDepthMaterial(side) {
    return new ShaderMaterial({
        side,
        uniforms: {
            size: { value: 1.0 },
            scale: { value: 1.0 },
            sizeAttenuation: { value: 0.0 },
        },
        vertexShader: `
          uniform float size;
          uniform float scale;
          uniform float sizeAttenuation;
          varying vec2 vHighPrecisionZW;

          #include <common>
          #include <batching_pars_vertex>
          #include <morphtarget_pars_vertex>
          #include <skinning_pars_vertex>

          void main() {
            #include <batching_vertex>
            #include <skinbase_vertex>
            #include <morphinstance_vertex>
            #include <begin_vertex>
            #include <morphtarget_vertex>
            #include <skinning_vertex>
            #include <project_vertex>

            gl_PointSize = size;
            if (sizeAttenuation > 0.5) {
              gl_PointSize *= scale / -mvPosition.z;
            }

            vHighPrecisionZW = gl_Position.zw;
          }
        `,
        fragmentShader: `
          varying vec2 vHighPrecisionZW;

          const vec4 PackFactors = vec4( 1.0, 256.0, 256.0 * 256.0, 256.0 * 256.0 * 256.0 );
          const float ShiftRight8 = 1. / 256.;
          const float Inv255 = 1. / 255.;
          const float PackUpscale = 256. / 255.;

          vec4 packDepthToRGBA(const in float depth) {
            if (depth <= 0.0) return vec4(0., 0., 0., 0.);
            else if (depth >= 1.0) return vec4(1., 1., 1., 0.);

            float vuf;
            float bf = modf( depth * PackFactors.b, vuf );
            float gf = modf( vuf * ShiftRight8, vuf );
            return vec4( vuf * Inv255, gf * PackUpscale, bf, 1.0 );
            // return vec4(depth, 0, 0, 1.0);
          }

          void main() {
            float depth = vHighPrecisionZW[ 0 ] / vHighPrecisionZW[ 1 ];
            depth = depth * 0.5 + 0.5; // NDC to [0,1]
            gl_FragColor = packDepthToRGBA(depth);
          }
        `,
    });
};
/**
 * 深度材质，继承自NodeMaterial，参考three.js的MeshDepthMaterial实现，并针对拾取场景进行了优化，确保在拾取时能正确编码和解码深度值
 * @ignore
*/
class MeshDepthNodeMaterial extends NodeMaterial {

    static get type() {
        return 'MeshDepthNodeMaterial';
    }

    constructor(side = FrontSide) {
        super();

        this.isMeshDepthNodeMaterial = true;
        this.name = 'MeshDepthNodeMaterial';
        this.side = side;
        this.fog = false;
        this.lights = false;
        this.toneMapped = false;

        const clipZW = modelViewProjection.zw;
        const depth01 = clipZW.x.div(clipZW.y).mul(0.5).add(0.5);

        const scaled = depth01.mul(PackFactors.z);
        const vuf0 = floor(scaled);
        const bf = fract(scaled);

        const vufDiv = vuf0.mul(ShiftRight8);
        const gf = fract(vufDiv);
        const vuf1 = floor(vufDiv);

        const packedDepth = vec4(
            vuf1.mul(Inv255),
            gf.mul(PackUpscale),
            bf,
            1.0
        );

        const depthLtZero = vec4(0.0, 0.0, 0.0, 0.0);
        const depthGtOne = vec4(1.0, 1.0, 1.0, 0.0);

        this.fragmentNode = depth01.greaterThanEqual(1.0).select(
            depthGtOne,
            depth01.lessThanEqual(0.0).select(depthLtZero, packedDepth)
        );
    }
};
// #endregion

/**
 * NDC坐标转换为世界坐标。
 * @param {Vector3} ndc - 标准化设备坐标
 * @param {HTMLCanvasElement} canvas - 画布元素
 * @param {Camera} camera - 相机对象
 * @param {Vector3} [result] - 结果存储对象
 * @returns {Vector3}
 * @ignore
*/
function ndcToWorldCoords(ndc, camera, result = new Vector3()) {
    result.copy(ndc);
    return result.unproject(camera);
};

let _hexColor = 0;

function getHexColor() {
    _hexColor++;
    if (_hexColor >= 0xffffff)
        _hexColor = 1;
    return _hexColor;
}
function getRandomColor() {
    return Math.floor(Math.random() * 0xffffff);
}
/**
 * @param {Map<number, Object3D>} pickingObjects
 * @returns {number}
 * @ignore
*/
function getRandomHexColor(pickingObjects) {
    let hexColor = getRandomColor();
    while (hexColor === 0 || hexColor === 0xffffff || pickingObjects.has(hexColor)) {
        hexColor = getRandomColor();
    }
    return hexColor;
}
/**
 * 获取材质对应的渲染面朝向。
 * 多材质数组无法用单一side表达，拾取时使用DoubleSide，保证两侧都能被命中。
 * @param {Material|Array<Material>} material
 * @returns {number}
 * @ignore
*/
function getMaterialSide(material) {
    return Array.isArray(material) ? DoubleSide : (material.side ?? FrontSide);
}
/**
 * @param {Object3D} object
 * @param {number} hexColor
 * @returns {Material}
 * @ignore
*/
function createPickMaterial(object, hexColor) {
    // 颜色以线性色彩空间存储，确保渲染目标（线性工作空间）输出时字节与拾取ID一致，
    // 避免 three.js 默认 sRGB→线性 转换导致读取像素颜色与注册ID不匹配。
    hexColor = new Color().setHex(hexColor, LinearSRGBColorSpace);
    if (object.isSprite)
        return new SpriteMaterial({
            color: hexColor,
            transparent: false,
            vertexColors: false,
            fog: false,
            toneMapped: false,
        });
    else if (object.material.isLine2NodeMaterial)
        return new Line2NodeMaterial({
            color: hexColor,
            transparent: false,
            vertexColors: false,
            fog: false,
            toneMapped: false,
            dashed: false,
        });
    else if (object.material.isLineDashedMaterial)
        return new LineDashedMaterial({
            color: hexColor,
            transparent: false,
            vertexColors: false,
            fog: false,
            toneMapped: false,
        });
    else if (object.material.isLineBasicMaterial)
        return new LineBasicMaterial({
            color: hexColor,
            transparent: false,
            vertexColors: false,
            fog: false,
            toneMapped: false,
        });
    else if (object.material.isLineMaterial)
        return new LineMaterial({
            color: hexColor,
            transparent: false,
            vertexColors: false,
            fog: false,
            toneMapped: false,
        });
    else if (object.isPoints)
        return new PointsMaterial({
            color: hexColor,
            transparent: false,
            vertexColors: false,
            fog: false,
            toneMapped: false,
        });
    else
        return new MeshBasicMaterial({
            color: hexColor,
            transparent: false,
            vertexColors: false,
            fog: false,
            toneMapped: false,
        });
};
/**
 * 替换对象材质为拾取材质
 * @param {Object3D} object - 要替换的对象
 * @param {Material} pickMaterial - 拾取材质
 * @param {Map<Object3D, Material>} originalMaterials - 原始材质映射表
 * @param {Map<Object3D, boolean>} originalFrustumCulleds - 原始视锥剔除映射表
 * @ignore
*/
function replaceToPickMaterial(object, pickMaterial, originalMaterials, originalFrustumCulleds) {
    originalMaterials.set(object, object.material);
    // 每次拾取时同步原材质的面朝向与深度测试：
    // - side：DoubleSide/BackSide对象从背面观察时也能被拾取；
    // - depthTest：保证遮挡关系与画面所见一致（depthWrite保持true，避免后方对象覆盖拾取颜色）。
    pickMaterial.side = getMaterialSide(object.material);
    pickMaterial.depthTest = Array.isArray(object.material) ? true : object.material.depthTest;
    if (object.isSprite) {
        pickMaterial.rotation = object.material.rotation;
        pickMaterial.sizeAttenuation = object.material.sizeAttenuation;
        // sizeAttenuation=false 时 Sprite 在屏幕上是固定像素大小，但世界空间包围体仍很小；
        // GPU 拾取使用 setViewOffset 只渲染拾取点周围的一小块区域，视锥极窄，远距离时该包围体会被视锥剔除，导致拾取不到。
        // 临时关闭视锥剔除，确保 Sprite 仍会参与渲染。
        if (object.material.sizeAttenuation === false) {
            originalFrustumCulleds.set(object, object.frustumCulled);
            object.frustumCulled = false;
        }
    } else if (object.material.isLine2NodeMaterial) {
        pickMaterial.worldUnits = object.material.worldUnits;
        pickMaterial.linewidth = object.material.linewidth;
        pickMaterial.dashed = object.material.dashed;
        pickMaterial.dashSize = object.material.dashSize;
        pickMaterial.dashOffset = object.material.dashOffset;
        pickMaterial.gapSize = object.material.gapSize;
        pickMaterial.scale = object.material.scale;
        // renderPick 使用 setViewOffset 只渲染拾取点周围的一小块区域，视锥极窄，
        // Line 的包围球易被剔除。必须始终临时关闭视锥剔除，确保 Line 参与渲染。
        originalFrustumCulleds.set(object, object.frustumCulled);
        object.frustumCulled = false;
    }
    else if (object.material.isLineDashedMaterial) {
        pickMaterial.linewidth = object.material.linewidth;
        pickMaterial.linecap = object.material.linecap;
        pickMaterial.linejoin = object.material.linejoin;
        pickMaterial.dashSize = object.material.dashSize;
        pickMaterial.gapSize = object.material.gapSize;
        pickMaterial.scale = object.material.scale;
        // renderPick 使用 setViewOffset 只渲染拾取点周围的一小块区域，视锥极窄，
        // Line 的包围球易被剔除。必须始终临时关闭视锥剔除，确保 Line 参与渲染。
        originalFrustumCulleds.set(object, object.frustumCulled);
        object.frustumCulled = false;
    } else if (object.material.isLineBasicMaterial) {
        pickMaterial.linewidth = object.material.linewidth;
        pickMaterial.linecap = object.material.linecap;
        pickMaterial.linejoin = object.material.linejoin;
        // renderPick 使用 setViewOffset 只渲染拾取点周围的一小块区域，视锥极窄，
        // Line 的包围球易被剔除。必须始终临时关闭视锥剔除，确保 Line 参与渲染。
        originalFrustumCulleds.set(object, object.frustumCulled);
        object.frustumCulled = false;
    } else if (object.material.isLineMaterial) {
        pickMaterial.worldUnits = object.material.worldUnits;
        pickMaterial.linewidth = object.material.linewidth;
        pickMaterial.dashed = object.material.dashed;
        pickMaterial.dashSize = object.material.dashSize;
        pickMaterial.gapSize = object.material.gapSize;
        pickMaterial.dashScale = object.material.dashScale;
        pickMaterial.dashOffset = object.material.dashOffset;
        // renderPick 使用 setViewOffset 只渲染拾取点周围的一小块区域，视锥极窄，
        // Line 的包围球易被剔除。必须始终临时关闭视锥剔除，确保 Line 参与渲染。
        originalFrustumCulleds.set(object, object.frustumCulled);
        object.frustumCulled = false;
    } else if (object.isPoints) {
        pickMaterial.size = object.material.size;
        pickMaterial.sizeAttenuation = object.material.sizeAttenuation;
        // renderPick 使用 setViewOffset 只渲染拾取点周围的一小块区域，视锥极窄，
        // Points 的包围球易被剔除。临时关闭视锥剔除，确保 Points 参与渲染。
        originalFrustumCulleds.set(object, object.frustumCulled);
        object.frustumCulled = false;
    }
    object.material = pickMaterial;
};
/**
 * 查找对象的根对象。
 * @param {Object3D} object - 要查找根对象的对象实例。
 * @returns {Object3D} 返回根对象实例。
 * @ignore
*/
function findRoot(object) {
    if (object.isRoot)
        return object;
    if (object.parent)
        return findRoot(object.parent);
    return object;
};

/**
 * 拾取管理器，封装了射线检测、颜色拾取和深度拾取等功能，并对外提供统一的拾取接口。
*/
class Picking extends Destroyable {
    /**
     * 构造实例
     * @param {WebGLRenderer|WebGPURenderer} renderer - 渲染器实例，支持WebGLRenderer和WebGPURenderer。
     * @constructor
    */
    constructor(renderer) {
        Check.defined('renderer', renderer);
        super();
        /**
         * 渲染器实例
         * @type {WebGLRenderer|WebGPURenderer}
         * @readonly
        */
        this.renderer = renderer;
        /**
         * 是否为WebGL渲染器
         * @type {boolean}
         * @readonly
        */
        this.isWebGLRenderer = (renderer instanceof WebGLRenderer);
        /**
         * 是否为WebGPU渲染器
         * @type {boolean}
         * @readonly
        */
        this.isWebGPURenderer = (renderer instanceof WebGPURenderer);
        const pixelRatio = renderer.getPixelRatio();
        /**
         * 射线发射器对象 - {@link https://threejs.org/docs/#Raycaster}
         * @type {Raycaster}
         * @readonly
        */
        this.raycaster = new Raycaster();
        /**
         * 整个场景窗口的颜色渲染目标
         * @type {RenderTarget}
         * @readonly
         * @private
        */
        this.windowColorRenderTarget = new RenderTarget(window.innerWidth * pixelRatio, window.innerHeight * pixelRatio, {
            format: RGBAFormat,
            type: UnsignedByteType,
            minFilter: LinearFilter,
            magFilter: LinearFilter,
        });
        /**
         * 整个场景窗口的深度渲染目标
         * @type {RenderTarget}
         * @readonly
         * @private
        */
        this.windowDepthRenderTarget = new RenderTarget(window.innerWidth * pixelRatio, window.innerHeight * pixelRatio, {
            format: RGBAFormat,
            // type: UnsignedByteType,
            minFilter: LinearFilter,
            magFilter: LinearFilter,
        });
        /**
         * 深度材质映射表，按材质的side区分并复用（最多3个），
         * 保证DoubleSide/BackSide对象也能生成正确的深度，同时避免为每个对象创建材质。
         * @type {Map<number, Material>}
         * @readonly
         * @private
        */
        this.depthMaterials = new Map();
        /**
         * 颜色拾取渲染目标
         * @type {RenderTarget}
         * @readonly
         * @private
         * @description PickSampleSize×PickSampleSize像素，只渲染拾取点周围的一小块区域。
        */
        this.pickingColorRenderTarget = new RenderTarget(PickSampleSize, PickSampleSize, {
            format: RGBAFormat,
            type: UnsignedByteType,
            minFilter: LinearFilter,
            magFilter: LinearFilter,
        });
        /**
         * 深度拾取渲染目标
         * @type {RenderTarget}
         * @readonly
         * @private
         * @description PickSampleSize×PickSampleSize像素，只渲染拾取点周围的一小块区域。
        */
        this.pickingDepthRenderTarget = new RenderTarget(PickSampleSize, PickSampleSize, {
            format: RGBAFormat,
            type: FloatType,
            minFilter: LinearFilter,
            magFilter: LinearFilter,
        });
        /**
         * 拾取场景
         * @type {Scene}
         * @readonly
         * @private
        */
        this.pickingScene = new Scene();
        /**
         * 拾取对象映射表
         * @type {Map<number, Object3D>}
         * @readonly
         * @private
        */
        this.pickingObjects = new Map();
        /**
         * 拾取材质映射表
         * @type {Map<Object3D, Material>}
         * @readonly
         * @private
        */
        this.pickingMaterials = new Map();
        /**
         * 已注册的InstancedSpriteCollection实例集合
         * @type {Set<InstancedSpriteCollection>}
         * @readonly
         * @private
        */
        this.instancedSpriteCollections = new Set();
        /**
         * InstancedSprite对象到拾取颜色ID的映射表
         * @type {Map<InstancedSprite, number>}
         * @readonly
         * @private
        */
        this.instancedSpritePickIds = new Map();
        /**
         * 原始父对象映射表
         * @type {Map<Object3D, Object3D>}
         * @readonly
         * @private
        */
        this.originalParents = new Map();
        /**
         * 原始材质映射表
         * @type {Map<Object3D, Material>}
         * @readonly
         * @private
        */
        this.originalMaterials = new Map();
        /**
         * 原始可见性映射表
         * @type {Map<Object3D, boolean>}
         * @readonly
         * @private
        */
        this.originalVisibles = new Map();
        /**
         * 原始视锥剔除映射表（用于拾取时临时禁用 Sprite 的视锥剔除）
         * @type {Map<Object3D, boolean>}
         * @readonly
         * @private
        */
        this.originalFrustumCulleds = new Map();
        /**
         * 是否启用随机颜色拾取
         * @type {boolean}
         * @default true
        */
        this.enableRandomColor = true;
        /**
         * 拾取模式
         * @type {PickingMode}
         * @default PickingMode.NORMAL
        */
        this.mode = PickingMode.NORMAL;
        /**
         * 忽略不可见对象
         * @type {boolean}
         * @default true 
        */
        this.ignoreInvisible = true;

        if (this.isWebGLRenderer) {
            // 兼容WebGLRenderer的isWebGLRenderTarget属性检查
            this.windowColorRenderTarget.isWebGLRenderTarget = true;
            this.windowDepthRenderTarget.isWebGLRenderTarget = true;
            this.pickingColorRenderTarget.isWebGLRenderTarget = true;
            this.pickingDepthRenderTarget.isWebGLRenderTarget = true;
            // 用于调试显示拾取渲染结果的正交相机
            this.postCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
            const postPlane = new PlaneGeometry(2, 2);
            const postMaterial = new ShaderMaterial({
                vertexShader: `
                    varying vec2 vUv;

                    void main() {
        	            vUv = uv;
        	            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                    }`,
                fragmentShader: `
                    varying vec2 vUv;
                    uniform sampler2D tDiffuse;
                    // uniform sampler2D tDepth;
                    // uniform float cameraNear;
                    // uniform float cameraFar;

                    // float readDepth( sampler2D depthSampler, vec2 coord ) {
                    // 	float fragCoordZ = texture2D( depthSampler, coord ).x;
                    // 	float viewZ = ( cameraNear * cameraFar ) / ( ( cameraFar - cameraNear ) * fragCoordZ - cameraFar );
                    // 	return ( viewZ + cameraNear ) / ( cameraNear - cameraFar );
                    // }

                    void main() {
        	            gl_FragColor = texture2D( tDiffuse, vUv );
        	            // float depth = readDepth(tDepth, vUv);
        	            // gl_FragColor.rgb = 1.0 - vec3(depth);
        	            // gl_FragColor.a = 1.0;
                    }`,
                uniforms: {
                    // cameraNear: { value: 0 },
                    // cameraFar: { value: 0 },
                    tDiffuse: { value: null },
                    // tDepth: { value: null }
                }
            });
            Object.defineProperties(postMaterial, {
                map: {
                    get() {
                        return postMaterial.uniforms.tDiffuse.value;
                    },
                    set(value) {
                        postMaterial.uniforms.tDiffuse.value = value;
                    }
                },
            });
            // 用于调试显示拾取渲染结果的四边形网格
            this.postQuad = new Mesh(postPlane, postMaterial);
            // 用于调试显示拾取渲染结果的场景
            this.postScene = new Scene();
            this.postScene.add(this.postQuad);
        } else if (this.isWebGPURenderer) {
            // 用于调试显示拾取渲染结果的四边形网格
            this.postQuad = new QuadMesh(new MeshBasicNodeMaterial({
                lights: false,
                toneMapped: false,
            }));
        }

        this._sessions = {
            ubyteBuffer: new Uint8Array(4 * PickSampleSize * PickSampleSize),
            floatBuffer: new Float32Array(4 * PickSampleSize * PickSampleSize),
            debugColorPicking: false,
            debugDepthPicking: false,
        };
    }
    /**
     * 当前渲染器的窗口画布元素
     * @type {HTMLCanvasElement}
     * @readonly
    */
    get canvas() {
        return this.renderer.domElement;
    }
    /**
     * 获取指定面朝向对应的深度材质（按需创建并复用）。
     * @param {number} side - 材质的渲染面朝向
     * @returns {Material}
     * @private
    */
    _getDepthMaterial(side) {
        let material = this.depthMaterials.get(side);
        if (material === undefined) {
            material = this.isWebGLRenderer ? createDepthMaterial(side) : new MeshDepthNodeMaterial(side);
            this.depthMaterials.set(side, material);
        }
        return material;
    }
    /**
     * 确保拾取结果函数，用于确保拾取结果对象的属性完整，可由用户自定义。
     * @param {PickedResult} result - 拾取结果对象
     * @return {PickedResult} 返回拾取结果对象
     * @private
    */
    ensurePickedResult(result) {
        if (result) {
            if (!result.position && result.point)
                result.position = result.point;
            else if (!result.point && result.position)
                result.point = result.position;
            if (result.object) {
                if (!result.root)
                    result.root = result.object.isInstancedSprite ? result.object._collection : findRoot(result.object);
                if (!result.mesh && result.object.isMesh)
                    result.mesh = result.object;
                if (!result.sprite && result.object.isSprite)
                    result.sprite = result.object;
                if (!result.instancedSprite && result.object.isInstancedSprite)
                    result.instancedSprite = result.object;
                if (!result.points && result.object.isPoints)
                    result.points = result.object;
                if (!result.line && (result.object.isLine || result.object.isLineSegments2))
                    result.line = result.object;
            }
        }
        return result;
    }
    /**
     * 是否显示颜色拾取场景至屏幕
     * @type {boolean}
    */
    set debugColorPicking(value) {
        this._sessions.debugColorPicking = (value === true);
        if (this._sessions.debugColorPicking)
            this._sessions.debugDepthPicking = false;
    }
    get debugColorPicking() {
        return this._sessions.debugColorPicking;
    }
    /**
     * 是否显示深度拾取场景至屏幕
     * @type {boolean}
    */
    set debugDepthPicking(value) {
        this._sessions.debugDepthPicking = (value === true);
        if (this._sessions.debugDepthPicking)
            this._sessions.debugColorPicking = false;
    }
    get debugDepthPicking() {
        return this._sessions.debugDepthPicking;
    }
    /**
     * 为InstancedSprite分配唯一的拾取颜色
     * @param {InstancedSprite} sprite - 要分配拾取颜色的InstancedSprite实例
     * @private
    */
    _assignInstancedSpritePickColor(sprite) {
        if (this.instancedSpritePickIds.has(sprite))
            return;
        const hexColor = this.enableRandomColor ? getRandomHexColor(this.pickingObjects) : getHexColor();
        sprite.pickColor.setHex(hexColor, LinearSRGBColorSpace);
        this.instancedSpritePickIds.set(sprite, hexColor);
        this.pickingObjects.set(hexColor, sprite);
    }
    /**
     * 注册拾取对象
     * @param {Object3D} object - 可拾取对象
    */
    registerObject(object) {
        traverse(object, (child) => {
            // InstancedSpriteCollection：注册其所有sprite的拾取颜色，不再深入其内部mesh
            if (child.isInstancedSpriteCollection) {
                this.instancedSpriteCollections.add(child);
                for (const sprite of child.instancedSprites)
                    this._assignInstancedSpritePickColor(sprite);
                return true; //停止遍历子对象
            }
            // InstancedSpriteMesh：由所属Collection统一处理，跳过
            if (child.isInstancedSpriteMesh)
                return true; //停止遍历子对象
            if (this.pickingMaterials.has(child)) {
                console.warn('该对象已注册。', child);
                return;
            }
            if (child.material) {
                // 生成唯一颜色ID
                const hexColor = this.enableRandomColor ? getRandomHexColor(this.pickingObjects) : getHexColor();
                this.pickingObjects.set(hexColor, child);
                // 创建拾取材质
                const pickMaterial = createPickMaterial(child, hexColor);
                this.pickingMaterials.set(child, pickMaterial);
                child.userData.pickId = pickMaterial.userData.pickId = hexColor;
                // child.userData.pickMaterial = pickMaterial;
            }
        });
        object.isRoot = true;
    }
    /**
     * 注销拾取对象
     * @param {Object3D} object - 可拾取对象
    */
    unregisterObject(object) {
        traverse(object, (child) => {
            // InstancedSpriteCollection：注销其所有sprite的拾取颜色
            if (child.isInstancedSpriteCollection) {
                this.instancedSpriteCollections.delete(child);
                for (const sprite of child.instancedSprites) {
                    const pickId = this.instancedSpritePickIds.get(sprite);
                    if (pickId !== undefined) {
                        this.instancedSpritePickIds.delete(sprite);
                        this.pickingObjects.delete(pickId);
                    }
                }
                return true; //停止遍历子对象
            }
            if (child.isInstancedSpriteMesh)
                return true; //停止遍历子对象
            const pickMaterial = this.pickingMaterials.get(child);
            if (pickMaterial) {
                this.pickingMaterials.delete(child);
                const pickId = child.userData.pickId ?? pickMaterial.userData.pickId;
                this.pickingObjects.delete(pickId);
            }
        });
    }
    /**
     * 注销所有拾取对象
    */
    unregisterAllObjects() {
        this.pickingObjects.clear();
        this.pickingMaterials.clear();
        this.instancedSpriteCollections.clear();
        this.instancedSpritePickIds.clear();
    }
    /**
     * 设置当前窗口大小
     * @param {number} width - 宽度
     * @param {number} height - 高度
     */
    setSize(width, height) {
        const pixelRatio = this.renderer.getPixelRatio();
        this.windowColorRenderTarget.setSize(width * pixelRatio, height * pixelRatio);
        this.windowDepthRenderTarget.setSize(width * pixelRatio, height * pixelRatio);
    }
    /**
     * 根据窗口位置获取射线对象
     * @param {Vector2} windowPosition - 窗口坐标位置，格式：{x: number, y: number}
     * @param {HTMLCanvasElement} canvas - 窗口画布元素
     * @param {Camera} camera - 相机对象
     * @param {Ray} [result] - 结果存储对象
     * @returns {Ray} 返回射线对象
    */
    getRayFromWindow(windowPosition, canvas, camera, result = new Ray()) {
        const ndc = getNDCInElement(canvas, windowPosition, scratchVector2);
        this.raycaster.setFromCamera(ndc, camera);
        result.origin.copy(this.raycaster.ray.origin);
        result.direction.copy(this.raycaster.ray.direction);
        return result;
    }
    /**
     * 根据起点和终点获取射线对象
     * @param {Vector3} from - 起点
     * @param {Vector3} to - 终点
     * @param {Ray} [result] - 结果存储对象
     * @returns {Ray} 返回射线对象
    */
    getRayFromPoints(from, to, result = new Ray()) {
        const direction = new Vector3().subVectors(to, from).normalize();
        result.set(from, direction);
        return result;
    }
    /**
     * 射线检测某个目标对象，即CPU拾取，返回所有相交结果数组
     * @param {Scene|Object3D|Array<Object3D>} target - 要检测的目标对象
     * @param {object} [options] - 配置参数
     * @param {number} [options.near] - 射线检测的最近距离，默认0
     * @param {number} [options.far] - 射线检测的最远距离，默认Infinity
     * @param {boolean} [options.recursive] - 是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {Array<PickedResult>} 返回与射线相交的结果对象数组，按照距离从近到远排序，详见{@link Picking.PickedResult}，如果没有相交对象，则返回空数组
    */
    raycast(target, options = {}) {
        this.raycaster.near = options.near ?? 0;
        this.raycaster.far = options.far ?? Infinity;
        const ignoreInvisible = options.ignoreInvisible ?? this.ignoreInvisible;
        const checkIgnore = options.checkIgnore;
        const intersects = [];
        if (Array.isArray(target))
            intersectObjects(target, this.raycaster, intersects, options.recursive, ignoreInvisible, checkIgnore);
        else
            intersectObject(target, this.raycaster, intersects, options.recursive, ignoreInvisible, checkIgnore);
        const result = [];
        intersects.forEach(intersect => {
            const pickedResult = this.ensurePickedResult(intersect);
            pickedResult && result.push(pickedResult);
        });
        return result;
    }
    /**
     * 从射线检测结果中选出最近的结果。
     * Points对象在阈值内可能返回多个顶点交点，若直接按distance取第一个可能选到相邻点；
     * 因此对同一Points对象先选出distanceToRay最小（离射线最近）的交点，再参与跨对象比较。
     * @param {Array<PickedResult>} results - raycast结果数组，按距离升序
     * @returns {PickedResult|undefined}
     * @private
    */
    _selectNearest(results) {
        if (!results || results.length === 0)
            return undefined;
        // 同一Points对象只保留离射线最近的交点
        const nearestOfPoints = new Map();
        for (const result of results) {
            const object = result && result.object;
            if (!object || object.isPoints !== true)
                continue;
            const current = nearestOfPoints.get(object);
            if (current === undefined || (result.distanceToRay ?? Infinity) < (current.distanceToRay ?? Infinity))
                nearestOfPoints.set(object, result);
        }
        // results已按distance升序，返回第一个有效结果（非Points的，或Points对象的最优交点）
        for (const result of results) {
            const object = result && result.object;
            if (object && object.isPoints === true && nearestOfPoints.get(object) !== result)
                continue;
            return result;
        }
        return results[0];
    }
    /**
     * 射线检测某个目标对象，即CPU拾取，只返回最近的相交结果对象。
     * 对Points对象，会在阈值内的多个顶点交点中选择离射线最近（distanceToRay最小）的一个，避免选中相邻点。
     * @param {Scene|Object3D|Array<Object3D>} target - 要检测的目标对象
     * @param {object} [options] - 配置参数
     * @param {number} [options.near] - 射线检测的最近距离，默认0
     * @param {number} [options.far] - 射线检测的最远距离，默认Infinity
     * @param {boolean} [options.recursive] - 是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {PickedResult|undefined} 返回与射线相交最近的结果对象，如果没有相交则返回undefined，详见{@link Picking.PickedResult}
    */
    raycastNearest(target, options = {}) {
        return this._selectNearest(this.raycast(target, options));
    }
    /**
     * 根据射线对象进行射线检测，即CPU拾取，返回所有相交结果数组
     * 
     * @param {Ray} ray - 射线对象
     * @param {Scene|Object3D|Array<Object3D>} target - 要检测的目标对象
     * @param {object} [options] - 配置参数
     * @param {number} [options.near] - 射线检测的最近距离，默认0
     * @param {number} [options.far] - 射线检测的最远距离，默认Infinity
     * @param {boolean} [options.recursive] - 是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {Array<PickedResult>} 返回与射线相交的结果对象数组，按照距离从近到远排序，详见{@link Picking.PickedResult}，如果没有相交对象，则返回空数组
    */
    raycastFromRay(ray, target, options = {}) {
        this.raycaster.set(ray.origin, ray.direction);
        return this.raycast(target, options);
    }
    /**
     * 根据射线对象进行射线检测，即CPU拾取，只返回最近的相交结果对象
     * 
     * @param {Ray} ray - 射线对象
     * @param {Scene|Object3D|Array<Object3D>} target - 要检测的目标对象
     * @param {object} [options] - 配置参数
     * @param {number} [options.near] - 射线检测的最近距离，默认0
     * @param {number} [options.far] - 射线检测的最远距离，默认Infinity
     * @param {boolean} [options.recursive] - 是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {PickedResult|undefined} 返回与射线相交最近的结果对象，如果没有相交则返回undefined，详见{@link Picking.PickedResult}
    */
    raycastNearestFromRay(ray, target, options) {
        return this._selectNearest(this.raycastFromRay(ray, target, options));
    }
    /**
     * 指定原点和方向的射线检测，即CPU拾取
     * 
     * @param {Vector3} origin - 射线原点
     * @param {Vector3} direction - 射线方向 
     * @param {Scene|Object3D|Array<Object3D>} target - 要检测的目标对象
     * @param {object} [options] - 配置参数
     * @param {number} [options.near] - 射线检测的最近距离，默认0
     * @param {number} [options.far] - 射线检测的最远距离，默认Infinity
     * @param {boolean} [options.recursive] - 是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {PickedResult|undefined} 返回与射线相交最近的结果对象，如果没有相交则返回undefined，详见{@link Picking.PickedResult}
    */
    raycastFromDirection(origin, direction, target, options) {
        this.raycaster.set(origin, direction);
        return this.raycast(target, options);
    }
    /**
     * 指定原点和方向的射线检测，即CPU拾取，只返回最近的相交结果对象
     * 
     * @param {Vector3} origin - 射线原点
     * @param {Vector3} direction - 射线方向 
     * @param {Scene|Object3D|Array<Object3D>} target - 要检测的目标对象
     * @param {object} [options] - 配置参数
     * @param {number} [options.near] - 射线检测的最近距离，默认0
     * @param {number} [options.far] - 射线检测的最远距离，默认Infinity
     * @param {boolean} [options.recursive] - 是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {PickedResult|undefined} 返回与射线相交最近的结果对象，如果没有相交则返回undefined，详见{@link Picking.PickedResult}
    */
    raycastNearestFromDirection(origin, direction, target, options) {
        return this._selectNearest(this.raycastFromDirection(origin, direction, target, options));
    }
    /**
     * 从相机发射射线进行检测，即CPU拾取，返回所有相交结果数组
     * 
     * @param {Vector2} ndc - 标准化设备坐标，格式：{x: number, y: number}，范围[-1, 1]
     * @param {Camera} camera - 相机对象
     * @param {Scene|Object3D|Array<Object3D>} target - 要检测的目标对象
     * @param {object} [options] - 配置参数
     * @param {number} [options.near] - 射线检测的最近距离，默认0
     * @param {number} [options.far] - 射线检测的最远距离，默认Infinity
     * @param {boolean} [options.recursive] - 是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {Array<PickedResult>} 返回与射线相交的结果对象数组，按照距离从近到远排序，详见{@link Picking.PickedResult}，如果没有相交对象，则返回空数组
     */
    raycastFromCamera(ndc, camera, target, options = {}) {
        this.raycaster.setFromCamera(ndc, camera);
        return this.raycast(target, options);
    }
    /**
     * 从相机发射射线进行检测，即CPU拾取，只返回最近的相交结果对象
     * 
     * @param {Vector2} ndc - 标准化设备坐标，格式：{x: number, y: number}，范围[-1, 1]
     * @param {Camera} camera - 相机对象
     * @param {Scene|Object3D|Array<Object3D>} target - 要检测的目标对象
     * @param {object} [options] - 配置参数
     * @param {number} [options.near] - 射线检测的最近距离，默认0
     * @param {number} [options.far] - 射线检测的最远距离，默认Infinity
     * @param {boolean} [options.recursive] - 是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {PickedResult|undefined} 返回与射线相交最近的结果对象，如果没有相交则返回undefined，详见{@link Picking.PickedResult}
     */
    raycastNearestFromCamera(ndc, camera, target, options) {
        return this._selectNearest(this.raycastFromCamera(ndc, camera, target, options));
    }
    /**
     * 从窗口位置发射射线进行检测，即CPU拾取，返回所有相交结果数组
     * @param {Vector2} windowPosition - 窗口坐标位置，格式：{x: number, y: number}
     * @param {HTMLCanvasElement} canvas - 窗口画布元素
     * @param {Camera} camera - 相机对象
     * @param {Scene|Object3D|Array<Object3D>} target - 要检测的目标对象
     * @param {object} [options] - 配置参数
     * @param {number} [options.near] - 射线检测的最近距离，默认0
     * @param {number} [options.far] - 射线检测的最远距离，默认Infinity
     * @param {boolean} [options.recursive] - 是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {Array<PickedResult>} 返回与射线相交的结果对象数组，按照距离从近到远排序，详见{@link Picking.PickedResult}，如果没有相交对象，则返回空数组
    */
    raycastFromWindow(windowPosition, canvas, camera, target, options) {
        const ndc = getNDCInElement(canvas, windowPosition, scratchVector2);
        return this.raycastFromCamera(ndc, camera, target, options);
    }
    /**
     * 从窗口位置发射射线进行检测，即CPU拾取，只返回最近的相交结果对象
     * @param {Vector2} windowPosition - 窗口坐标位置，格式：{x: number, y: number}
     * @param {HTMLCanvasElement} canvas - 窗口画布元素
     * @param {Camera} camera - 相机对象
     * @param {Scene|Object3D|Array<Object3D>} target - 要检测的目标对象
     * @param {object} [options] - 配置参数
     * @param {number} [options.near] - 射线检测的最近距离，默认0
     * @param {number} [options.far] - 射线检测的最远距离，默认Infinity
     * @param {boolean} [options.recursive] - 是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {PickedResult|undefined} 返回与射线相交最近的结果对象，如果没有相交则返回undefined，详见{@link Picking.PickedResult}
    */
    raycastNearestFromWindow(windowPosition, canvas, camera, target, options) {
        return this._selectNearest(this.raycastFromWindow(windowPosition, canvas, camera, target, options));
    }
    /**
     * 从起点到终点发射射线进行检测，即CPU拾取，返回所有相交结果数组
     * @param {Vector3} from - 射线起点
     * @param {Vector3} to - 射线终点
     * @param {Scene|Object3D|Array<Object3D>} target - 要检测的目标对象
     * @param {object} [options] - 配置参数
     * @param {boolean} [options.recursive] - 是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {Array<PickedResult>} 返回与射线相交的结果对象数组，按照距离从近到远排序，详见{@link Picking.PickedResult}，如果没有相交对象，则返回空数组
    */
    raycastFromPoints(from, to, target, options = {}) {
        const direction = new Vector3().subVectors(to, from).normalize();
        const distance = from.distanceTo(to);
        this.raycaster.set(from, direction);
        return this.raycast(target, { ...options, near: 0, far: distance });
    }
    /**
     * 从起点到终点发射射线进行检测，即CPU拾取，只返回最近的相交结果对象
     * @param {Vector3} from - 射线起点
     * @param {Vector3} to - 射线终点
     * @param {Scene|Object3D|Array<Object3D>} target - 要检测的目标对象
     * @param {object} [options] - 配置参数
     * @param {boolean} [options.recursive] - 是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {PickedResult|undefined} 返回与射线相交最近的结果对象，如果没有相交则返回undefined，详见{@link Picking.PickedResult}
    */
    raycastNearestFromPoints(from, to, target, options) {
        return this._selectNearest(this.raycastFromPoints(from, to, target, options));
    }
    /**
     * 渲染拾取场景，包含颜色与深度
     * @param {WebGLRenderer|WebGPURenderer} renderer - 渲染器实例
     * @param {Camera} camera - 相机
     * @param {Scene|Object3D|Array<Object3D>} target - 拾取目标，可以是场景、对象或对象数组
     * @param {RenderTarget} [colorRenderTarget] - 颜色拾取渲染目标
     * @param {RenderTarget} [depthRenderTarget] - 深度拾取渲染目标
     * @param {object} [options] - 配置参数
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @private
    */
    renderScene(renderer, camera, target, colorRenderTarget, depthRenderTarget, options = {}) {
        const { pickingMaterials, originalParents, originalMaterials, originalVisibles, originalFrustumCulleds } = this;
        const ignoreInvisible = options.ignoreInvisible ?? this.ignoreInvisible;
        const checkIgnore = options.checkIgnore;
        const hasCheckIgnore = (typeof checkIgnore === 'function');
        const instancedSpriteCollections = [];
        let pointsSize, pointsSizeAttenuation;

        let scene = null;
        if (target.isScene) {
            scene = target;
        } else if (target.isObject3D) {
            scene = this.pickingScene;
            originalParents.set(target, target.parent);
            // 使用attach保持世界变换：普通add会在渲染时按本地矩阵重算世界矩阵，
            // 导致嵌套在有变换的父级下的目标渲染到错误位置，从而GPU拾取错位。
            scene.attach(target);
        } else if (Array.isArray(target)) {
            scene = this.pickingScene;
            target.forEach(child => {
                originalParents.set(child, child.parent);
                scene.attach(child);
            });
        } else {
            throw new Error("target参数必须是Scene、Object3D或Object3D数组类型。");
        }

        const callback = (child) => {
            // checkIgnore返回为true的对象设置为不可见
            if (hasCheckIgnore && checkIgnore(child)) {
                originalVisibles.set(child, child.visible);
                child.visible = false;
                return true; //返回true，停止遍历子对象
            }
            // 处理不可见对象
            if (child.visible === false) {
                // 强制显示不可见对象
                originalVisibles.set(child, child.visible);
                child.visible = true;
            }
            // InstancedSpriteCollection：记录并在颜色渲染阶段切换拾取颜色
            if (child.isInstancedSpriteCollection) {
                instancedSpriteCollections.push(child);
                return true; //停止遍历子对象（其内部mesh由collection统一处理）
            }
            // InstancedSpriteMesh：由所属Collection统一处理，跳过
            if (child.isInstancedSpriteMesh)
                return true;
            // 记录Points对象的尺寸，用于深度渲染时匹配点大小
            if (child.isPoints) {
                pointsSize = child.material.size;
                pointsSizeAttenuation = child.material.sizeAttenuation;
            }
            // 替换拾取材质
            if (colorRenderTarget && pickingMaterials.has(child)) {
                const pickMaterial = pickingMaterials.get(child);
                replaceToPickMaterial(child, pickMaterial, originalMaterials, originalFrustumCulleds);
            }
        };

        // traverse the scene and replace materials
        ignoreInvisible ? traverseVisible(scene, callback) : traverse(scene, callback);
        // store the original background and environment and overrideMaterial
        const background = scene.background;
        const environment = scene.environment;
        const overrideMaterial = scene.overrideMaterial;
        scene.background = scene.environment = scene.overrideMaterial = null;
        // store the original renderTarget
        const renderTarget = renderer.getRenderTarget();
        // 颜色渲染前：切换InstancedSprite为拾取颜色
        if (colorRenderTarget && instancedSpriteCollections.length > 0) {
            for (const collection of instancedSpriteCollections) {
                for (const sprite of collection.instancedSprites) {
                    this._assignInstancedSpritePickColor(sprite);
                    sprite.enablePickColor = true;
                }
                collection.update();
            }
        }
        if (colorRenderTarget) {
            renderer.setRenderTarget(colorRenderTarget);
            // render the scene
            renderer.render(scene, camera);
        }
        // 颜色渲染后：恢复InstancedSprite正常渲染
        if (colorRenderTarget && instancedSpriteCollections.length > 0) {
            for (const collection of instancedSpriteCollections) {
                for (const sprite of collection.instancedSprites)
                    sprite.enablePickColor = false;
                collection.update();
            }
        }
        // 恢复颜色拾取材质
        originalMaterials.forEach((material, child) => {
            child.material = material;
        });
        originalMaterials.clear();
        if (depthRenderTarget) {
            // 实例化精灵：切换深度模式（复用其 billboard 顶点着色器），而非隐藏
            if (instancedSpriteCollections.length > 0) {
                for (const collection of instancedSpriteCollections) {
                    for (const mesh of collection.children) {
                        if (mesh.isInstancedSpriteMesh) {
                            mesh.material.enableDepth = true;
                        }
                    }
                }
            }
            // 其余对象：按对象替换为深度材质（overrideMaterial 会覆盖实例化精灵材质，故改为按对象替换）
            // 深度材质按原材质的side复用共享实例；深度阶段固定depthTest/depthWrite为true，
            // 以得到该像素最近的几何深度（若depthTest为false则被遮挡对象不写深度，回读会失败）。
            const depthCallback = (child) => {
                if (child.isInstancedSpriteCollection) return true;
                if (child.isInstancedSpriteMesh) return true; // 已通过 enableDepth 处理
                if (child.material) {
                    const originalMaterial = child.material;
                    originalMaterials.set(child, originalMaterial);
                    child.material = this._getDepthMaterial(getMaterialSide(originalMaterial));
                }
            };
            ignoreInvisible ? traverseVisible(scene, depthCallback) : traverse(scene, depthCallback);
            // 匹配Points对象的点大小（gl_PointSize 按画布dpr与高度校准，仅WebGL深度材质有uniforms）
            if (pointsSize !== undefined) {
                this.depthMaterials.forEach((material) => {
                    if (material.uniforms) {
                        material.uniforms.size.value = pointsSize * renderer.getPixelRatio();
                        material.uniforms.scale.value = renderer.domElement.clientHeight * 0.5;
                        material.uniforms.sizeAttenuation.value = pointsSizeAttenuation ? 1 : 0;
                    }
                });
            }
            renderer.setRenderTarget(depthRenderTarget);
            // render the scene
            renderer.render(scene, camera);
            // 恢复实例化精灵深度模式
            if (instancedSpriteCollections.length > 0) {
                for (const collection of instancedSpriteCollections) {
                    for (const mesh of collection.children) {
                        if (mesh.isInstancedSpriteMesh) {
                            mesh.material.enableDepth = false;
                        }
                    }
                }
            }
            // 恢复深度材质
            originalMaterials.forEach((material, child) => {
                child.material = material;
            });
            originalMaterials.clear();
        }
        // restore the original renderTarget
        renderer.setRenderTarget(renderTarget);
        // restore the original background and environment and overrideMaterial
        scene.background = background;
        scene.environment = environment;
        scene.overrideMaterial = overrideMaterial;
        // restore the original visibles
        originalVisibles.forEach((visible, child) => {
            child.visible = visible;
        });
        originalVisibles.clear();
        // restore the original frustumCulled (Sprite with sizeAttenuation=false)
        originalFrustumCulleds.forEach((frustumCulled, child) => {
            child.frustumCulled = frustumCulled;
        });
        originalFrustumCulleds.clear();
        // restore the object to its original parent
        if (originalParents.size > 0) {
            originalParents.forEach((parent, child) => {
                // 同样使用attach还原，确保世界变换保持不变
                if (parent)
                    parent.attach(child);
                else
                    child.removeFromParent();
            });
            originalParents.clear();
        }
    }
    /**
     * 计算拾取采样区域（drawing-buffer像素坐标）：以光标所在像素为中心，边长PickSampleSize。
     * @param {WebGLRenderer|WebGPURenderer} renderer - 渲染器实例
     * @param {Vector2} windowPosition - 窗口坐标位置
     * @returns {{x:number,y:number,fullWidth:number,fullHeight:number,clientWidth:number,clientHeight:number}}
     * @private
    */
    _getPickRegion(renderer, windowPosition) {
        const canvas = renderer.domElement;
        const fullWidth = canvas.width;
        const fullHeight = canvas.height;
        const half = Math.floor(PickSampleSize / 2);
        return {
            x: Math.floor(windowPosition.x * fullWidth / canvas.clientWidth) - half,
            y: Math.floor(windowPosition.y * fullHeight / canvas.clientHeight) - half,
            fullWidth,
            fullHeight,
            clientWidth: canvas.clientWidth,
            clientHeight: canvas.clientHeight,
        };
    }
    /**
     * 将采样区域内的像素坐标转换为窗口（CSS像素）坐标。
     * @param {object} region - _getPickRegion的返回值
     * @param {number} pixelX - 像素列索引
     * @param {number} pixelY - 像素行索引
     * @returns {{x:number,y:number}}
     * @private
    */
    _pixelToWindowPosition(region, pixelX, pixelY) {
        return {
            x: (region.x + pixelX + 0.5) * region.clientWidth / region.fullWidth,
            y: (region.y + pixelY + 0.5) * region.clientHeight / region.fullHeight,
        };
    }
    /**
     * 根据窗口位置渲染拾取场景，只渲染窗口位置对应的像素点，包含颜色与深度
     * @param {WebGLRenderer|WebGPURenderer} renderer - 渲染器实例
     * @param {Vector2} windowPosition - 窗口坐标位置，格式：{x: number, y: number} 
     * @param {Camera} camera - 相机
     * @param {Scene|Object3D|Array<Object3D>} target - 拾取目标，可以是场景、对象或对象数组
     * @param {RenderTarget} [colorRenderTarget] - 颜色拾取渲染目标
     * @param {RenderTarget} [depthRenderTarget] - 深度拾取渲染目标
     * @param {object} [options] - 配置参数
     * @param {PickTargetType} [options.pickTarget] - 指定拾取的目标类型，默认PickTargetType.ALL
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @private
    */
    renderOnWindowPosition(renderer, windowPosition, camera, target, colorRenderTarget, depthRenderTarget, options = {}) {
        // 采样区域以光标所在的 drawing-buffer 像素为中心，1个RT像素对应1个drawing-buffer像素
        // （gl_PointSize等屏幕空间尺寸的单位是drawing-buffer像素，这样颜色/深度拾取的点大小
        // 才能与屏幕上可见的点一致，DPR>1时不会放大）。
        const region = this._getPickRegion(renderer, windowPosition);
        camera.setViewOffset(
            region.fullWidth,   // full width (drawing buffer)
            region.fullHeight,  // full height (drawing buffer)
            region.x,           // rect x
            region.y,           // rect y
            PickSampleSize,     // rect width
            PickSampleSize,     // rect height
        );
        try {
            // render to picking render target
            this.renderScene(renderer, camera, target, colorRenderTarget, depthRenderTarget, options);
        } finally {
            // clear the view offset so rendering returns to normal
            camera.clearViewOffset();
        }
    }
    /**
     * @param {WebGLRenderer} renderer - 渲染器实例
     * @param {Vector2} windowPosition - Window coordinates to perform picking on，格式：{x: number, y: number}
     * @param {Camera} camera - 相机
     * @param {Scene|Object3D|Array<Object3D>} target - 拾取目标，可以是场景、对象或对象数组
     * @param {object} [options] - 配置参数
     * @param {PickTargetType} [options.pickTarget] - 指定拾取的目标类型，默认PickTargetType.ALL
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {RenderPickResult|undefined} 同步返回拾取结果，包含拾取到的对象与位置点，未拾取到则返回undefined。
     * @private
    */
    glRenderPick(renderer, windowPosition, camera, target, options = {}) {
        const { pickingColorRenderTarget, pickingDepthRenderTarget } = this;
        const pickTarget = options.pickTarget ?? PickTargetType.ALL;
        const pickObject = pickTarget === PickTargetType.POSITION ? false : true;
        const pickPosition = pickTarget === PickTargetType.OBJECT ? false : true;
        const region = this._getPickRegion(renderer, windowPosition);

        this.renderOnWindowPosition(renderer, windowPosition, camera, target, (pickObject ? pickingColorRenderTarget : undefined), (pickPosition ? pickingDepthRenderTarget : undefined), options);

        let object = undefined, position = undefined;
        let pixelX = Math.floor(PickSampleSize / 2), pixelY = Math.floor(PickSampleSize / 2);
        if (pickObject) {
            // read the color render target pixels
            const ubyteBuffer = this._sessions.ubyteBuffer;
            renderer.readRenderTargetPixels(
                pickingColorRenderTarget,
                0, // x
                0, // y
                PickSampleSize, // width
                PickSampleSize, // height
                ubyteBuffer);
            const picked = this._findPickColorPixel(ubyteBuffer);
            object = picked.object;
            if (object !== undefined) {
                pixelX = picked.pixelX;
                pixelY = picked.pixelY;
            }
        }
        if (pickPosition) {
            // read the depth render target pixels
            const floatBuffer = this._sessions.floatBuffer;
            renderer.readRenderTargetPixels(
                pickingDepthRenderTarget,
                0, // x
                0, // y
                PickSampleSize, // width
                PickSampleSize, // height
                floatBuffer);
            if (!pickObject) {
                // 仅拾取位置时，自行寻找离采样中心最近的合法深度像素
                const picked = this._findPickDepthPixel(floatBuffer);
                pixelX = picked.pixelX;
                pixelY = picked.pixelY;
            }
            // 使用与颜色像素相同的采样点解码位置，保证object与position对应同一像素
            position = this._decodeDepthBuffer(floatBuffer, renderer, this._pixelToWindowPosition(region, pixelX, pixelY), camera, pixelX, pixelY);
        }
        if (object || position) {
            const result = {};
            if (object)
                result.object = object;
            if (position)
                result.position = result.point = position;
            return result;
        }
    }
    /**
     * 从颜色缓冲区中选出离采样区域中心最近的拾取对象。
     * 中心像素优先；非中心像素只接受线/点类对象（它们较细，单像素采样容易漏检），
     * 避免放大普通网格/精灵的拾取范围。
     * @param {Uint8Array} buffer - 颜色缓冲区
     * @returns {{object: Object3D|undefined, pixelX: number, pixelY: number}}
     * @private
    */
    _findPickColorPixel(buffer) {
        const size = PickSampleSize;
        const center = Math.floor(size / 2);
        const rowStride = getBufferRowStride(buffer, size, size);
        let object, pixelX = center, pixelY = center, bestDistance = Infinity;
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                const offset = y * rowStride + x * 4;
                const id = (buffer[offset] << 16) | (buffer[offset + 1] << 8) | buffer[offset + 2];
                if (id === 0) continue;
                const hit = this.pickingObjects.get(id);
                if (hit === undefined) continue;
                const distance = Math.abs(x - center) + Math.abs(y - center);
                if (distance > 0 && !(hit.isLine || hit.isLineSegments2 || hit.isPoints))
                    continue;
                if (distance < bestDistance) {
                    bestDistance = distance;
                    object = hit;
                    pixelX = x;
                    pixelY = y;
                }
            }
        }
        return { object, pixelX, pixelY };
    }
    /**
     * 从深度缓冲区中选出离采样区域中心最近的合法深度像素。
     * @param {Float32Array} floatBuffer - 深度缓冲区
     * @returns {{pixelX: number, pixelY: number, found: boolean}}
     * @private
    */
    _findPickDepthPixel(floatBuffer) {
        const size = PickSampleSize;
        const center = Math.floor(size / 2);
        const rowStride = getBufferRowStride(floatBuffer, size, size);
        let pixelX = center, pixelY = center, bestDistance = Infinity, found = false;
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                const offset = y * rowStride + x * 4;
                if (floatBuffer[offset + 3] <= 0) continue;
                if (unpackRGBToDepth(floatBuffer, offset) === 0) continue;
                const distance = Math.abs(x - center) + Math.abs(y - center);
                if (distance < bestDistance) {
                    bestDistance = distance;
                    pixelX = x;
                    pixelY = y;
                    found = true;
                }
            }
        }
        return { pixelX, pixelY, found };
    }
    /**
     * 从深度缓冲区解码世界坐标位置。
     * @param {Float32Array} floatBuffer - 深度缓冲区
     * @param {WebGLRenderer|WebGPURenderer} renderer - 渲染器实例
     * @param {Vector2} windowPosition - 窗口中对应的坐标位置，格式：{x: number, y: number}
     * @param {Camera} camera - 相机
     * @param {number} [pixelX] - 像素列索引
     * @param {number} [pixelY] - 像素行索引
     * @returns {Vector3|undefined} 拾取到的世界坐标位置，未拾取到则返回undefined。
     * @private
    */
    _decodeDepthBuffer(floatBuffer, renderer, windowPosition, camera, pixelX = Math.floor(PickSampleSize / 2), pixelY = Math.floor(PickSampleSize / 2)) {
        const rowStride = getBufferRowStride(floatBuffer, PickSampleSize, PickSampleSize);
        const offset = pixelY * rowStride + pixelX * 4;
        if (floatBuffer[offset + 3] > 0) {
            const depth = unpackRGBToDepth(floatBuffer, offset);
            if (depth !== 0) {
                const ndc = getNDCInElement(renderer.domElement, windowPosition, scratchVector3);
                ndc.z = depth * 2 - 1;
                return ndcToWorldCoords(ndc, camera);
            }
        }
    }
    /**
     * 精化拾取结果的位置信息（NORMAL模式使用）：对拾取到的对象做射线检测获取精确位置。
     * InstancedSprite不是Object3D，无法直接做射线检测，需检测其所属的InstancedSpriteCollection。
     * @param {Vector2} windowPosition - 窗口坐标位置，格式：{x: number, y: number}
     * @param {HTMLCanvasElement} canvas - 窗口画布元素
     * @param {Camera} camera - 相机对象
     * @param {PickedResult} result - GPU拾取结果对象
     * @param {object} options - 配置参数
     * @returns {PickedResult|undefined} 精化后的拾取结果对象
     * @private
    */
    _refinePickPosition(windowPosition, canvas, camera, result, options) {
        if (result && result.object && result.object.isInstancedSprite) {
            const collection = result.object._collection;
            const intersects = this.raycastFromWindow(windowPosition, canvas, camera, collection, options);
            const match = intersects.find(intersect => intersect.object === result.object);
            if (match)
                result.position = result.point = match.point;
            return result;
        }
        // 射线未命中时保留GPU已命中的对象，避免把拾取结果整体丢弃
        // （骨骼/形变网格、Points/Line2阈值、自定义raycast等场景下两者可能不一致）
        return this.raycastNearestFromWindow(windowPosition, canvas, camera, result.object, options) ?? result;
    }
    /**
     * @param {WebGPURenderer} renderer - 渲染器实例
     * @param {Vector2} windowPosition - Window coordinates to perform picking on，格式：{x: number, y: number}
     * @param {Camera} camera - 相机
     * @param {Scene|Object3D|Array<Object3D>} target - 拾取目标，可以是场景、对象或对象数组
     * @param {object} [options] - 配置参数
     * @param {PickTargetType} [options.pickTarget] - 指定拾取的目标类型，默认PickTargetType.ALL
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {Promise<RenderPickResult|undefined>} 异步返回拾取结果，包含拾取到的对象与位置点，未拾取到则返回undefined。
     * @private
    */
    async gpuRenderPick(renderer, windowPosition, camera, target, options = {}) {
        // WebGPU渲染器未初始化，则初始化
        if (!renderer.hasInitialized())
            await renderer.init();

        const { pickingColorRenderTarget, pickingDepthRenderTarget } = this;
        const pickTarget = options.pickTarget ?? PickTargetType.ALL;
        const pickObject = pickTarget === PickTargetType.POSITION ? false : true;
        const pickPosition = pickTarget === PickTargetType.OBJECT ? false : true;
        const region = this._getPickRegion(renderer, windowPosition);

        this.renderOnWindowPosition(renderer, windowPosition, camera, target, (pickObject ? pickingColorRenderTarget : undefined), (pickPosition ? pickingDepthRenderTarget : undefined), options);

        let object = undefined, position = undefined;
        let pixelX = Math.floor(PickSampleSize / 2), pixelY = Math.floor(PickSampleSize / 2);
        if (pickObject) {
            // read the color render target pixels
            const ubyteBuffer = await renderer.readRenderTargetPixelsAsync(
                pickingColorRenderTarget,
                0, // x
                0, // y
                PickSampleSize, // width
                PickSampleSize, // height
            );
            const picked = this._findPickColorPixel(ubyteBuffer);
            object = picked.object;
            if (object !== undefined) {
                pixelX = picked.pixelX;
                pixelY = picked.pixelY;
            }
        }
        if (pickPosition) {
            // read the depth render target pixels
            const floatBuffer = await renderer.readRenderTargetPixelsAsync(
                pickingDepthRenderTarget,
                0, // x
                0, // y
                PickSampleSize, // width
                PickSampleSize, // height
            );
            if (!pickObject) {
                // 仅拾取位置时，自行寻找离采样中心最近的合法深度像素
                const picked = this._findPickDepthPixel(floatBuffer);
                pixelX = picked.pixelX;
                pixelY = picked.pixelY;
            }
            // 使用与颜色像素相同的采样点解码位置，保证object与position对应同一像素
            position = this._decodeDepthBuffer(floatBuffer, renderer, this._pixelToWindowPosition(region, pixelX, pixelY), camera, pixelX, pixelY);
        }
        if (object || position) {
            const result = {};
            if (object)
                result.object = object;
            if (position)
                result.position = result.point = position;
            return result;
        }
    }
    /**
     * @param {WebGLRenderer} renderer - 渲染器实例 
     * @param {Vector2} windowPosition - Window coordinates to perform picking on，格式：{x: number, y: number}
     * @param {Camera} camera - 相机对象
     * @param {Scene|Object3D|Array<Object3D>} target - 拾取目标对象，可以是场景、对象或对象数组
     * @param {object} [options] - 配置参数
     * @param {PickingMode} [options.mode] - 拾取模式，未指定则使用{@link Picking#mode}属性
     * @param {PickTargetType} [options.pickTarget] - 指定拾取的目标类型，默认PickTargetType.ALL
     * @param {number} [options.near] - 射线检测的最近距离，默认0
     * @param {number} [options.far] - 射线检测的最远距离，默认Infinity
     * @param {boolean} [options.recursive] - 射线检测是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {PickedResult|undefined} 同步返回拾取结果对象，详见{@link Picking.PickedResult}。
    */
    glPick(renderer, windowPosition, camera, target, options = {}) {
        const canvas = this.canvas;
        const pickingMode = options.mode ?? this.mode;
        let result = undefined;
        switch (pickingMode) {
            case PickingMode.FAST:
                result = this.glRenderPick(renderer, windowPosition, camera, target, options);
                break;
            case PickingMode.PRECISION:
                result = this.raycastNearestFromWindow(windowPosition, canvas, camera, target, options);
                break;
            case PickingMode.NORMAL:
                const pickTarget = options.pickTarget ?? PickTargetType.ALL;
                result = this.glRenderPick(renderer, windowPosition, camera, target, { ...options, pickTarget: PickTargetType.OBJECT });
                if (result && pickTarget !== PickTargetType.OBJECT) {
                    result = this._refinePickPosition(windowPosition, canvas, camera, result, options);
                }
                break;
        }
        return this.ensurePickedResult(result);
    }
    /**
     * @param {WebGPURenderer} renderer - 渲染器实例 
     * @param {Vector2} windowPosition - Window coordinates to perform picking on，格式：{x: number, y: number}
     * @param {Camera} camera - 相机对象
     * @param {Scene|Object3D|Array<Object3D>} target - 拾取目标对象，可以是场景、对象或对象数组
     * @param {object} [options] - 配置参数
     * @param {PickingMode} [options.mode] - 拾取模式，未指定则使用{@link Picking#mode}属性
     * @param {PickTargetType} [options.pickTarget] - 指定拾取的目标类型，默认PickTargetType.ALL
     * @param {number} [options.near] - 射线检测的最近距离，默认0
     * @param {number} [options.far] - 射线检测的最远距离，默认Infinity
     * @param {boolean} [options.recursive] - 射线检测是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {Promise<PickedResult|undefined>} 异步返回拾取结果对象，详见{@link Picking.PickedResult}。
    */
    async gpuPick(renderer, windowPosition, camera, target, options = {}) {
        const canvas = this.canvas;
        const pickingMode = options.mode ?? this.mode;
        let result = undefined;
        switch (pickingMode) {
            case PickingMode.FAST:
                result = await this.gpuRenderPick(renderer, windowPosition, camera, target, options);
                break;
            case PickingMode.PRECISION:
                result = this.raycastNearestFromWindow(windowPosition, canvas, camera, target, options);
                break;
            case PickingMode.NORMAL:
                const pickTarget = options.pickTarget ?? PickTargetType.ALL;
                result = await this.gpuRenderPick(renderer, windowPosition, camera, target, { ...options, pickTarget: PickTargetType.OBJECT });
                if (result && pickTarget !== PickTargetType.OBJECT) {
                    result = this._refinePickPosition(windowPosition, canvas, camera, result, options);
                }
                break;
        }
        return this.ensurePickedResult(result);
    }
    /**
     * 根据窗口位置拾取，WebGL同步返回，WebGPU异步返回拾取结果。
     * @param {Vector2} windowPosition - Window coordinates to perform picking on，格式：{x: number, y: number}
     * @param {Camera} camera - 相机对象
     * @param {Scene|Object3D|Array<Object3D>} target - 拾取目标对象，可以是场景、对象或对象数组
     * @param {object} [options] - 配置参数
     * @param {PickingMode} [options.mode] - 拾取模式，未指定则使用{@link Picking#mode}属性
     * @param {PickTargetType} [options.pickTarget] - 指定拾取的目标类型，默认PickTargetType.ALL
     * @param {number} [options.near] - 射线检测的最近距离，默认0
     * @param {number} [options.far] - 射线检测的最远距离，默认Infinity
     * @param {boolean} [options.recursive] - 射线检测是否递归检测子对象，默认true
     * @param {boolean} [options.ignoreInvisible] - 是否忽略不可见对象，未指定则使用{@link Picking#ignoreInvisible}属性
     * @param {Function} [options.checkIgnore] - 是否忽略对象的回调函数，参数为对象实例，返回true表示忽略该对象，false表示不忽略
     * @returns {PickedResult|Promise<PickedResult>} 拾取结果，WebGL同步返回，WebGPU异步返回，详见{@link Picking.PickedResult}。
    */
    pick(windowPosition, camera, target, options = {}) {
        const renderer = this.renderer;
        if (renderer.isWebGLRenderer)
            return this.glPick(renderer, windowPosition, camera, target, options);
        else if (renderer.isWebGPURenderer)
            return this.gpuPick(renderer, windowPosition, camera, target, options);
        else
            throw new Error("renderer must be WebGLRenderer or WebGPURenderer.");
    }
    /**
     * 根据标准化设备坐标拾取，因WebGPU的设计限制，无法同步读取像素，因此使用异步方法，异步返回拾取结果。
     * @param {Vector2} ndc - 标准化设备坐标，格式：{x: number, y: number}，范围[-1, 1]
     * @param {Camera} camera - 相机对象
     * @param {Scene|Object3D|Array<Object3D>} target - 拾取目标对象，可以是场景、对象或对象数组
     * @param {object} [options] - 配置参数，同{@link Picking#pick}方法的options参数
     * @returns {PickedResult|Promise<PickedResult>} 拾取结果，WebGL同步返回，WebGPU异步返回，详见{@link Picking.PickedResult}。
    */
    pickFromNDC(ndc, camera, target, options = {}) {
        const canvas = this.canvas;
        const windowPosition = ndcToWindowPosition(ndc, canvas.clientWidth, canvas.clientHeight, true, scratchWindowPosition);
        if (windowPosition)
            return this.pick(windowPosition, camera, target, options);
    }
    /**
     * 获取整个场景窗口的颜色拾取内容
     * @param {Camera} camera - 相机
     * @param {Scene|Object3D|Array<Object3D>} target - 拾取目标对象，可以是场景、对象或对象数组
     * @param {object} [options] - 配置参数，详见{@link Picking#renderScene}options参数
     * @returns {RenderTarget} 颜色拾取渲染目标
    */
    getWindowColorRenderTarget(camera, target, options = {}) {
        this.renderScene(this.renderer, camera, target, this.windowColorRenderTarget, undefined, options);
        return this.windowColorRenderTarget;
    }
    /**
     * 获取整个场景窗口的深度拾取内容
     * @param {Camera} camera - 相机
     * @param {Scene|Object3D|Array<Object3D>} target - 拾取目标对象，可以是场景、对象或对象数组
     * @param {object} [options] - 配置参数，详见{@link Picking#renderScene}options参数
     * @returns {RenderTarget} 深度拾取渲染目标
    */
    getWindowDepthRenderTarget(camera, target, options = {}) {
        this.renderScene(this.renderer, camera, target, undefined, this.windowDepthRenderTarget, options);
        return this.windowDepthRenderTarget;
    }
    /**
     * 将颜色拾取或深度拾取内容渲染至屏幕以方便调试
     * @param {Scene} scene
     * @param {Camera} camera
     * @private
    */
    renderDebug(scene, camera) {
        if (this.debugColorPicking === true || this.debugDepthPicking === true) {
            if (this.debugColorPicking === true) {
                const target = this.getWindowColorRenderTarget(camera, scene);
                if (this.postQuad.material.map !== target.texture) {
                    this.postQuad.material.map = target.texture;
                    this.postQuad.material.needsUpdate = true;
                }
            } else if (this.debugDepthPicking === true) {
                const target = this.getWindowDepthRenderTarget(camera, scene);
                if (this.postQuad.material.map !== target.texture) {
                    this.postQuad.material.map = target.texture;
                    this.postQuad.material.needsUpdate = true;
                }
            }
            const renderer = this.renderer;
            // render to screen
            renderer.setRenderTarget(null);
            if (this.postQuad.isQuadMesh)
                this.postQuad.render(renderer);
            else
                renderer.render(this.postScene, this.postCamera);
        }
    }
    dispose() {
        this.pickingObjects.clear();
        this.pickingMaterials.clear();
        this.instancedSpriteCollections.clear();
        this.instancedSpritePickIds.clear();
        this.originalMaterials.clear();
        this.originalFrustumCulleds.clear();
        this.depthMaterials.forEach(material => material.dispose());
        this.depthMaterials.clear();
        this.pickingColorRenderTarget.dispose();
        this.pickingDepthRenderTarget.dispose();
        this.windowColorRenderTarget.dispose();
        this.windowDepthRenderTarget.dispose();
        if (this.postQuad.isQuadMesh) {
            // WebGPU QuadMesh：dispose() 只释放几何体，材质需单独释放
            this.postQuad.material.dispose();
            this.postQuad.dispose();
        } else {
            // WebGL Mesh：几何体与材质需分别释放
            this.postQuad.geometry.dispose();
            this.postQuad.material.dispose();
        }
    }
    onDestroy() {
        this.dispose();
    }
};
/**
 * 拾取模式枚举，参见 {@link PickingMode}。
 * @enum {string}
 * @static
 * @memberof Picking
*/
Picking.Mode = PickingMode;
/**
 * 拾取目标类型枚举，参见 {@link PickTargetType}。
 * @enum {string}
 * @static
 * @memberof Picking
*/
Picking.PickTargetType = PickTargetType;

export default Picking;
export { Picking, PickingMode, PickTargetType };

