# Phaser 3.90 网页游戏速查卡（fcloud 沙箱预装）

`/opt/fcloud-game/phaser.min.js` = Phaser **3.90.0**（MIT，1.2MB），`/opt/fcloud-game/zzfx.min.js` = ZzFX 1.4.0（MIT，1.2KB）。
两者都是**单文件全局变量**，不经过 npm、不联网、不需要打包器。下面每个 API 都在 Phaser 3.90.0 + 无头 Chromium 里验证过。

## 0. 拷进产物（必须做，否则产物离线打不开）

```bash
mkdir -p /workspace/dist/js
cp /opt/fcloud-game/phaser.min.js /opt/fcloud-game/zzfx.min.js /workspace/dist/js/
```

`dist/index.html` 里用**相对路径**引用（产物挂在 `<域名>/<taskId>/` 子路径下，`/js/x.js` 会 404）：

```html
<script src="./js/phaser.min.js"></script>
<script src="./js/zzfx.min.js"></script>
<script src="./main.js"></script>
```

**不要**写 CDN 链接、不要 `import phaser from 'phaser'`、不要 `npm install`。只能用 Phaser **3.x** 写法（4.x 的 `setTintFill` / `Geom.Point` / `TAU` 语义不同，会静默失效）。

## 1. 最小骨架（菜单 → 游戏 → 结算）

```js
const W = 800, H = 600;
new Phaser.Game({
  type: Phaser.AUTO, width: W, height: H, parent: 'game',
  backgroundColor: '#0b1020',
  scale: { mode: Phaser.Scale.FIT, autoCenter: Phaser.Scale.CENTER_BOTH }, // 手机自适应、不变形
  physics: { default: 'arcade', arcade: { debug: false } },
  scene: [BootScene, MenuScene, GameScene],
});

class GameScene extends Phaser.Scene {
  constructor() { super('Game'); }
  create() {
    this.hp = 3; this.score = 0;
    this.hud = this.add.text(16, 12, '', { fontFamily: 'sans-serif', fontSize: 20, color: '#fff' })
      .setScrollFactor(0).setDepth(100);          // HUD 不跟随镜头
    this.keys = this.input.keyboard.addKeys('W,A,S,D,SPACE,UP,DOWN,LEFT,RIGHT');
    this.input.on('pointerdown', () => this.fire());   // 触屏/鼠标
    this.player = this.physics.add.sprite(400, 500, 'ship');
    this.player.setCollideWorldBounds(true); this.player.body.setSize(24, 24, true);
  }
  update(t, dt) {
    // dt 单位毫秒；用 dt 算位移，速度才与刷新率无关（不要用固定 +1）
    const k = this.keys, v = 320, d = dt / 1000;
    if (k.A.isDown || k.LEFT.isDown) this.player.x -= v * d;
    if (k.D.isDown || k.RIGHT.isDown) this.player.x += v * d;
    if (k.W.isDown || k.UP.isDown) this.player.y -= v * d;
    if (k.S.isDown || k.DOWN.isDown) this.player.y += v * d;
    this.player.x = Phaser.Math.Clamp(this.player.x, 0, W);
  }
}
```

`this.scene.restart()` 重开一局；`this.scene.start('Menu')` 回菜单；`this.scene.add(key, scene, true)` 动态加场景。
最高分存 `localStorage`（用 `this.registry` 也能在同一局各场景间传值）。

## 2. 离屏纹理生成：**禁止用单色矢量方块当角色**

`this.add.rectangle()` 画出来的纯色方块**不能当主角 / 敌人 / 道具**。用 Graphics 画出轮廓 + 渐变 + 内阴影，`generateTexture` 烘成纹理，再用 `image`/`sprite` 显示：

```js
// 飞碟：外形 + 高光 + 描边 + 发光核心
makeShipTexture(scene, key = 'ship') {
  const g = scene.make.graphics({ x: 0, y: 0, add: false });
  g.fillStyle(0x12203b, 1).fillEllipse(32, 26, 56, 28);          // 底盘
  g.fillGradientStyle(0x6fe3ff, 0x6fe3ff, 0x1b4f8f, 0x0a1f3d, 1); // 自上而下渐变
  g.fillEllipse(32, 22, 52, 22);                                   // 顶盖
  g.fillStyle(0xffffff, 0.55).fillEllipse(26, 18, 18, 7);          // 高光
  g.fillStyle(0xffd166, 1).fillCircle(32, 30, 5);                  // 核心
  g.lineStyle(2, 0x8ff0ff, 0.9).strokeEllipse(32, 22, 52, 22);      // 描边
  g.generateTexture(key, 64, 56); g.destroy();
  return key;
}
// 用：this.add.image(x, y, makeShipTexture(this))
```

要点：`make.graphics({ add: false })` 是离屏的、不进显示列表；`generateTexture(key, w, h)` 后必须 `destroy()`；同一 key 只生成一次（`this.textures.exists(key)` 先判断）。
发光/拖尾再加一层 `setBlendMode(Phaser.BlendModes.ADD)` 的同纹理副本或粒子，比单纯改颜色像样得多。

**渐变色的暗端不能贴近背景色**：`fillGradientStyle(左上, 右上, 左下, 右下, alpha)` 对 `fillRect` / `fillEllipse` / `fillTriangle` / `fillCircle` / `fillRoundedRect` 都生效（已实测），但如果暗端写成 `0x3a0a12` 这种接近背景 `#0b1020` 的色，成品在深色背景上会**看起来像空心的只有一个描边轮廓**。让最暗的一档保持比背景亮 2–3 档（例如深背景上用 `0x8c3a1f` 而不是 `0x3a0a12`），或者干脆整块用亮色渐变 + 深色描边。

## 3. 粒子爆发（受击 / 击杀 / 拾取都要有）

```js
// 一个可复用的爆点发射器：先在 create 里建好，之后只调 explode
this.sparks = this.add.particles(0, 0, 'spark', {
  speed: { min: 60, max: 260 }, lifespan: { min: 220, max: 520 },
  scale: { start: 0.7, end: 0 }, alpha: { start: 1, end: 0 },
  blendMode: 'ADD', quantity: 1, emitting: false,
});
// 触发：爆 14 颗在 (x, y)
this.sparks.explode(14, x, y);
// 跟着某个对象连续喷（推进器、护盾）
this.thruster = this.add.particles(0, 0, 'spark', { speed: 90, lifespan: 300, emitting: true });
this.thruster.startFollow(this.player, 0, 18);
```

## 4. 受击闪白 / 伤害飘字 / 震屏

```js
hitFx(obj, damage, x, y) {
  obj.setTintFill(0xffffff);                                  // 整块闪白
  this.time.delayedCall(60, () => obj.clearTint());            // 60ms 后复原
  this.cameras.main.shake(120, 0.008);                         // 震屏（时长, 强度）
  const t = this.add.text(x, y - 16, `-${damage}`, { fontFamily: 'sans-serif', fontSize: 22, color: '#ff5d5d' })
    .setOrigin(0.5).setDepth(200);
  this.tweens.add({ targets: t, y: y - 54, alpha: 0, duration: 520, onComplete: () => t.destroy() });
  this.sparks.explode(10, x, y);
}
// 加分的绿色飘字同理，把颜色换 #7dffa0、文字换 `+${n}`
// 全屏闪一下：this.cameras.main.flash(120, 255, 255, 255)
```

`prefers-reduced-motion` 时关掉 `shake` / `flash`（照抄原模板 `COMMON_GAME` 的要求）。

## 5. zzfx 音效（现场合成，零音频文件）

```js
cp /opt/fcloud-game/zzfx.min.js 到 dist/js/，然后：
zzfx(...[1.1,,400,,.2,.1,1,1.5,,,300,,.1,.5,,.1]);   // 激光
zzfx(...[1.3,,80,.05,.3,.4,1,3,,,70,.2,.3,,,.2]);    // 受击
zzfx(...[.6,,450,,.05,.3,1,.5,,,90]);                // 拾取/加分
```

- 参数是 20 个可选数字（音量、随机度、频率、包络…），**照抄上面三组就能用**；想改音高只调第 3 个参数。
- 浏览器要求**用户手势后**才能出声：在首次 `pointerdown` / 点击「开始」时调 `zzfxX.resume()`，之后再播放。
- `zzfxX` 是脚本作用域的 `let` 变量，**`window.zzfxX` 是 undefined**，直接写 `zzfxX` 即可。
- 音量：`zzfxV = 0.3`（全局，可读可写）。静音开关就把它设 0 / 恢复原值。
- 一局里同一音效不要每帧都放（会把 AudioContext 堆爆），加个 ≥60ms 的节流。

## 6. 常见坑（验收会因此判失败）

- **主角/敌人是纯色方块**：用第 2 节的离屏纹理方案，至少三层（轮廓 + 渐变 + 高光）。
- **标题页是黑底 + 弹窗**：菜单场景也要有活的游戏世界当背景（滚动的星空 / 漂移的云 / 缓慢旋转的场景），可以叠一层 `相机 shake` 之外的轻动画，别用不透明遮罩把画面糊死。
- **用 `this.load.image()` 拉 png**：产物只有 dist 里的文件，没放图就 404。图案一律代码生成（Graphics / generateTexture）。
- **`this.add.rectangle` 当 HUD 底**：可以，但要有圆角/半透明/描边，别做成一整块死板色块。
- **固定步长**：`this.player.x += 5` 会让 144Hz 屏快 2.4 倍，用 `dt`。
- **控制台报错**：`GL Driver Message ... GPU stall due to ReadPixels` 是 SwiftShader 的 **warning**，不用管、也不要去"修"；只把真正的 error 清零。
- **文字出界**：`add.text` 的 x/y 用画布坐标，HUD 记得 `setScrollFactor(0)`，手机窄屏下别写死 x=760。
