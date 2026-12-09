// Shared world conventions for every module.
//
// Units are metres, Y is up. You are the goalkeeper.
//   origin (0,0,0)  = centre of YOUR goal line, on the turf
//   +X              = your right
//   -Z              = down the pitch, toward the penalty taker
//   +Z              = behind you, into your own net
// The camera sits just behind the goal line looking toward -Z.

export const GOAL = {
  halfWidth: 3.66,     // posts at x = -3.66 and +3.66
  height: 2.44,        // underside of the crossbar
  postRadius: 0.06,
  depth: 2.0,          // how far the net runs back (+Z)
};

export const PITCH = {
  length: 105,         // far goal line at z = -105
  halfWidth: 34,       // touchlines at x = -34 and +34
  spotZ: -11,          // penalty spot
  boxDepth: 16.5,      // penalty area runs to z = -16.5, x within +-20.16
  boxHalfWidth: 20.16,
  sixDepth: 5.5,       // six-yard box runs to z = -5.5, x within +-9.16
  sixHalfWidth: 9.16,
  arcRadius: 9.15,     // penalty arc and centre circle
};

export const BALL = { radius: 0.11, mass: 0.43 };

export const KEEPER = {
  eyeHeight: 1.6,      // camera height
  camZ: 1.25,          // camera sits this far behind the goal line, inside the goal, so the frame is in view
  gloveZ: -0.5,        // the plane the gloves move on, just in front of the goal line
  reach: { minX: -3.9, maxX: 3.9, minY: 0.12, maxY: 2.75 },
};

// The away team takes the penalties; the home team is yours.
export const KITS = {
  home: { shirt: 0x1565c0, shorts: 0xffffff, socks: 0x1565c0 },
  away: { shirt: 0xd32f2f, shorts: 0x111318, socks: 0xd32f2f, skin: 0xc68e6a, boots: 0x15171c },
};
