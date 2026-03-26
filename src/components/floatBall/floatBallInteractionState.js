/**
 * 悬浮球交互状态（由 FloatBallShell 产生，纯展示组件只依赖此形状，便于替换任意样式实现）。
 *
 * @typedef {object} FloatBallInteractionState
 * @property {boolean} isHovered        指针是否在命中区内
 * @property {boolean} isPressed        主键是否按下
 * @property {boolean} isDragging       按下且已产生拖动位移
 * @property {number} velocityX         拖动速度 X（平滑后）
 * @property {number} velocityY         拖动速度 Y
 * @property {number} speed             hypot(velocityX, velocityY)
 * @property {number} dirX              单位方向 X（低速时为 0）
 * @property {number} dirY              单位方向 Y
 * @property {number} hoverVelocityX    悬停时在球上滑动的平滑速度
 * @property {number} hoverVelocityY
 * @property {number} hoverSpeed
 * @property {number} lastFrameDx       最近一帧 movementX（拖动中）
 * @property {number} lastFrameDy
 * @property {number} normalizedDragSpeed  [0,1]
 * @property {number} normalizedHoverSpeed [0,1]
 */

export const FLOAT_BALL_PHYSICS_DEFAULT = {
  /** 越高越平顺，方向/标量更适合直接驱动样式（不用瞬时 movement） */
  dragVelocitySmooth: 0.74,
  hoverVelocitySmooth: 0.78,
  /** 像素/帧 量级；与 movement 合一时易接近 1，高光/挤压更明显 */
  maxVisualSpeed: 6,
  maxHoverVisualSpeed: 6.5,
};

/**
 * @param {Partial<typeof FLOAT_BALL_PHYSICS_DEFAULT>} [override]
 */
export function mergeFloatBallPhysics(override) {
  return { ...FLOAT_BALL_PHYSICS_DEFAULT, ...override };
}

export function createInitialFloatBallInteraction() {
  return {
    isHovered: false,
    isPressed: false,
    isDragging: false,
    velocityX: 0,
    velocityY: 0,
    speed: 0,
    dirX: 0,
    dirY: 0,
    hoverVelocityX: 0,
    hoverVelocityY: 0,
    hoverSpeed: 0,
    lastFrameDx: 0,
    lastFrameDy: 0,
    normalizedDragSpeed: 0,
    normalizedHoverSpeed: 0,
  };
}

function clamp01(n) {
  if (n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}

/**
 * @param {FloatBallInteractionState} ix
 * @param {ReturnType<typeof mergeFloatBallPhysics>} physics
 */
export function recomputeDerivedInteractionFields(ix, physics) {
  const sp = Math.hypot(ix.velocityX, ix.velocityY);
  ix.speed = sp;
  /* 阈值过高时慢拖方向常丢失；视觉层会再用 lastFrame 补方向 */
  if (sp < 0.12) {
    ix.dirX = 0;
    ix.dirY = 0;
  } else {
    ix.dirX = ix.velocityX / sp;
    ix.dirY = ix.velocityY / sp;
  }
  ix.normalizedDragSpeed = clamp01(sp / physics.maxVisualSpeed);

  const hsp = Math.hypot(ix.hoverVelocityX, ix.hoverVelocityY);
  ix.hoverSpeed = hsp;
  ix.normalizedHoverSpeed = clamp01(hsp / physics.maxHoverVisualSpeed);
}
