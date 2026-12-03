// Balance numbers and round settings
// Shared between the browser client and the game server. No DOM, no three.js in here.

export const CONFIG = {
  roundTime: 180,          // set from map size each round: small 2:00, medium 3:00, large 4:00
  freezeTime: 15,          // monster frozen at start
  cells: 16,               // map is cells x cells
  cellSize: 4,             // meters per cell (corridor width)
  wallHeight: 3,
  wallThick: 0.2,
  loopChance: 0.16,        // extra wall removals that create circuits
  braidChance: 0.6,        // chance to open up each dead end
  rooms: 4,                // big open rooms with pillars
  pillarChance: 0.55,
  lightChance: 0.7,        // fraction of cells with a ceiling panel
  deadLightChance: 0.1,
  entityFlickerRadius: 14, // lights within this distance of the Entity go haywire
  flickerChance: 0.1,
  walkSpeed: 3.2,
  sprintSpeed: 5.9,
  crouchSpeed: 1.6,
  monsterSpeed: 4.65,       // between walk and sprint
  terrorRadius: 24,        // survivors inside this range get the heartbeat + red vignette...
  terrorBoost: 1.03,       // ...and the Entity moves 3% faster (walk and Dash) while anyone is inside it
  entityBurstSpeed: 8,   // Entity burst: much faster than a sprinting survivor
  entityBurstTime: 3,
  entityBurstCooldown: 12.5, // starts when the burst ends
  mimicCooldown: 13,
  mimicSpeed: 3.7,         // disguised walking speed: a bit faster than a walking survivor, well under their sprint       // Mimic: time before it can disguise again after unveiling
  revealTime: 0.55,        // unveiling takes this long; no attacks until it's done
  sprintTime: 10,          // seconds of sprint on a full bar
  exhaustCooldown: 6.5,      // if the bar hits zero: no sprinting for this long (bar refills during it)
  staminaRegen: 1/7,       // normal refill rate when not sprinting
  maxRewind: 0.3,          // online: how far back (s) the server may look when checking an Entity attack (lag compensation)
  biteRange: 1.5,          // [1] bite: same reach as the old attack
  biteCooldown: 1.0,
  swipeRange: 2.3,          // [2] arm swipe: longer reach, wide arc
  swipeCooldown: 3,
  catchRecover: 1.5,       // Entity is slowed briefly after catching someone
  hearSprint: 20,
  hearWalk: 7,
  visionRange: 30,
  visionFov: 110,          // degrees
  survivors: 5,
  leanSurvivor: 0.45,      // how far you can lean out (m), limited by walls
  leanEntity: 0.6,
  entityCrouchSpeed: 0.55, // Entity speed multiplier while crouched
  entityCrouchRing: 0.45,  //   ...and its warning ring (red vignette/heartbeat) and light-flicker radius shrink to this
  ventDensity: 0.025,      // vents per cell (16x16 map = ~6 vents)
  ripCooldown: 17,         // Entity: rip a vent open (E)
  ripRoot: 1.0,            // Entity is stuck in place while ripping
  ripEjectDelay: 0.45,     // hider gets thrown out this long after the rip starts
  ripAttackLock: 1.4,      // Entity can't bite/swipe this long after ripping (head start for the hider)
  longHalls: 2,            // long straight Level 0 hallways cut through the maze
  darkWings: 1,            // big regions where the lights never worked
  wetDensity: 0.08,        // fraction of the map that's soaked carpet (loud footsteps)
  fogFar: 25,
  corruptTime: 120,
  redTime: 30,             // last N seconds: every light turns red
  lateStepLoud: 1.8,       // ...survivor footsteps this much louder (and heard 1.5x farther)
  lateVentTime: 5,         // ...and in those last N seconds the vent meter is only this long (smilers at 5 s)
  blackoutMin: 25,         // seconds between regional blackouts (random in range)
  blackoutMax: 45,
  blackoutRadius: 2.5,     // in cells (~10 m across)
  blackoutDur: [8,12],     // seconds the region stays dark
  darkVision: 6,           // how far survivors (and bots) can see inside a blackout
  entityDarkVision: 9,     // the Entity sees a bit farther in the dark
  entityRedVision: 1.12,   // ...and a little farther once the lights turn red
  pushRange: 1.4,          // [F] survivor shove: reach
  pushCooldown: 8,         //   seconds between shoves
  pushDown: 1.0,           //   the shoved survivor is on the floor this long
  pushDist: 0.7,           //   and knocked back this far
  pounceRange: 2.2,        // Mimic: attacking while disguised = instant unveil + bite with this reach
  pounceTime: 1.5,         // any unveil gives a burst this long...
  pounceSpeed: 6.4,        // ...at this speed (faster than a sprinting survivor)
  ventWarn: 12,            // seconds in a vent: first insanity warning
  ventSmilers: 16,         // smilers start showing
  ventDeath: 20,           // smilers get you
  shiftTimes: [120, 60, 30], // WRONG WAY anomaly: the maze rearranges at these seconds left
  shiftFrac: 0.06,         // ...opening and closing this fraction of cells' worth of walls each time
  leverHold: 3,            // BREAKER: a pulled lever stays down this long; both down (2 different players) = fire
  breakerCooldown: 30,     //   then it recharges for this long
  pingTime: 3,             //   survivors see the Entity through walls (red dot) this long
  watcherSpeed: 5.0,       // THE WATCHER: glide speed while nobody is looking (m/s)
  watcherCatch: 0.95,      //   pins you when it gets this close
  watcherPin: 2,           //   pinned this long
  watcherGone: 15,         //   then it's gone this long before turning up somewhere else
  watcherSanity: 0.75,     //   a pin fills your vent meter to at least this much
  watcherView: 0.95,       //   half-angle (rad) of a survivor's view that freezes it
  watcherSight: 24,        //   ...out to this far
  flashBattery: 70,        // LAST LIGHT: seconds of flashlight
  flashRecharge: 0.15,     //   battery back per second while it's off
  flashSight: 22,          //   a lit flashlight gives you away from this far in the dark
  lastLightAt: 30,         //   the last light dies with this much time left
  lastDarkBonus: 4,        //   the Entity's dark vision grows by up to this much as the lights die
  campRadius: 5,           // staying inside this radius (m)...
  campTime: 20,            //   ...this long pings you to the Entity
  campPingTime: 3,         //   the Entity sees them for this long (red dot), then it counts again
  campWarn: 12,            //   survivors get warned from here
  botLeverRange: 30,       //   bots answer a breaker call from this far (m)
  botLeverStart: 0.02,     //   chance per second a calm bot in range starts a breaker attempt itself
  spawnSpread: 3,          // survivors spawn at least this many cells apart
  spawnSafe: 4,            // ...and the Entity at least this many cells from every survivor
  sanityRecover: 1,        // sanity time drained per second once you're out
};

// untouched copy, restored at the start of every round (anomalies modify CONFIG)
export const BASE_CONFIG=JSON.parse(JSON.stringify(CONFIG));

export const ROUND_TIME={12:120,16:180,20:240};   // round length follows map size

export function resetConfig(size){ for(const k of Object.keys(CONFIG)) if(!(k in BASE_CONFIG)) delete CONFIG[k];   // drop flags an anomaly added last round (they used to stack)
  Object.assign(CONFIG,JSON.parse(JSON.stringify(BASE_CONFIG))); CONFIG.cells=size; CONFIG.roundTime=ROUND_TIME[size]||180; }
