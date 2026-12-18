import { agentOrb, type AgentAvatarMood } from "@t3tools/client-runtime/state/agent-appearance";
import {
  agentAvatarMoodGesture,
  hasAgentAvatarRestingMotion,
  isAgentAvatarMovingMood,
  scheduleAgentAvatarMotion,
  type AgentAvatarGesture,
} from "@t3tools/client-runtime/state/agent-avatar-motion";
import { memo, useCallback, useEffect, useMemo, useRef, useLayoutEffect } from "react";
import { AccessibilityInfo, Animated, AppState, Easing, Image, View } from "react-native";

import { AGENT_ORB_IMAGES } from "./agentOrbImages";

const FLOW_DEEP_DURATION_MS = 10_000;
const FLOW_DUST_DURATION_MS = 6_200;

/**
 * Rotation in degrees from the layer's actual native position, guarded by an
 * epoch counter so an interrupted turn never snaps or overrides a newer move.
 */
function turnBy(
  value: Animated.Value,
  by: number,
  duration: number,
  epochRef: { current: number },
  expectedEpoch: number,
) {
  value.stopAnimation((current) => {
    if (epochRef.current !== expectedEpoch) return;
    Animated.timing(value, {
      toValue: current + by,
      duration,
      easing: Easing.inOut(Easing.ease),
      useNativeDriver: true,
    }).start();
  });
}

const spinLayer = (
  base: Animated.Value,
  flow: Animated.Value,
  flowRange: readonly [string, string],
) => ({
  transform: [
    {
      rotate: base.interpolate({
        inputRange: [0, 360],
        outputRange: ["0deg", "360deg"],
        extrapolate: "extend",
      }),
    },
    {
      rotate: flow.interpolate({
        inputRange: [0, 1],
        outputRange: [flowRange[0], flowRange[1]],
        extrapolate: "extend",
      }),
    },
  ],
});

/** Same orb as desktop; the containing row owns its accessible name. */
export const AgentAvatar = memo(function AgentAvatar(props: {
  readonly agentId: string;
  readonly online: boolean;
  readonly avatarColor?: number | null | undefined;
  /** What the agent is doing; offline agents sleep whatever this says. */
  readonly mood?: AgentAvatarMood | undefined;
  readonly size: number;
}) {
  const mood = props.mood ?? "idle";
  const moving = props.online && isAgentAvatarMovingMood(mood);
  const deep = useRef(new Animated.Value(0)).current;
  const dust = useRef(new Animated.Value(0)).current;
  const flowDeep = useRef(new Animated.Value(0)).current;
  const flowDust = useRef(new Animated.Value(0)).current;
  const swell = useRef(new Animated.Value(1)).current;
  const shake = useRef(new Animated.Value(0)).current;
  const turnEpochRef = useRef(0);
  const flowEpochRef = useRef(0);
  const moodRef = useRef(mood);
  const previousMoodRef = useRef(mood);
  const activeRef = useRef(AppState.currentState === "active");
  const reducedRef = useRef(true);
  const sizeRef = useRef(props.size);
  useLayoutEffect(() => {
    moodRef.current = mood;
    sizeRef.current = props.size;
  });

  const deepStyle = useMemo(() => spinLayer(deep, flowDeep, ["0deg", "360deg"]), [deep, flowDeep]);
  const dustStyle = useMemo(() => spinLayer(dust, flowDust, ["0deg", "-360deg"]), [dust, flowDust]);

  const play = useCallback(
    (gesture: AgentAvatarGesture) => {
      if (gesture.turn) {
        const epoch = ++turnEpochRef.current;
        turnBy(deep, gesture.turn.deep, gesture.duration, turnEpochRef, epoch);
        turnBy(dust, gesture.turn.dust, gesture.duration, turnEpochRef, epoch);
      }
      if (gesture.name === "shake") {
        const offset = Math.max(1.5, sizeRef.current * 0.03);
        Animated.sequence([
          Animated.timing(shake, {
            toValue: -offset,
            duration: gesture.duration * 0.2,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
          }),
          Animated.timing(shake, {
            toValue: offset,
            duration: gesture.duration * 0.25,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
          }),
          Animated.timing(shake, {
            toValue: -offset * 0.5,
            duration: gesture.duration * 0.25,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
          }),
          Animated.timing(shake, {
            toValue: 0,
            duration: gesture.duration * 0.3,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
          }),
        ]).start();
      } else if (gesture.root) {
        Animated.sequence([
          Animated.timing(swell, {
            toValue: 1.07,
            duration: gesture.duration * 0.38,
            easing: Easing.out(Easing.ease),
            useNativeDriver: true,
          }),
          Animated.timing(swell, {
            toValue: 0.985,
            duration: gesture.duration * 0.34,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
          }),
          Animated.timing(swell, {
            toValue: 1,
            duration: gesture.duration * 0.28,
            easing: Easing.inOut(Easing.ease),
            useNativeDriver: true,
          }),
        ]).start();
      }
    },
    [deep, dust, shake, swell],
  );

  useEffect(() => {
    const previous = previousMoodRef.current;
    previousMoodRef.current = mood;
    if (previous === mood || !props.online || !activeRef.current || reducedRef.current || moving) {
      return;
    }
    const gesture = agentAvatarMoodGesture(mood);
    if (gesture) play(gesture);
  }, [mood, moving, play, props.online]);

  useEffect(() => {
    if (!props.online) return;
    let active = AppState.currentState === "active";
    let reduced = reducedRef.current;
    let disposed = false;
    let cancelDirector: (() => void) | undefined;
    let stopFlow: (() => void) | undefined;
    activeRef.current = active;

    const rest = () => {
      turnEpochRef.current += 1;
      deep.stopAnimation();
      dust.stopAnimation();
      swell.stopAnimation();
      shake.stopAnimation();
      swell.setValue(1);
      shake.setValue(0);
    };

    const startFlow = () => {
      if (stopFlow) return;
      const epoch = ++flowEpochRef.current;
      turnEpochRef.current += 1;
      deep.stopAnimation();
      dust.stopAnimation();
      let deepLoop: Animated.CompositeAnimation | undefined;
      let dustLoop: Animated.CompositeAnimation | undefined;
      flowDeep.stopAnimation((raw) => {
        if (disposed || flowEpochRef.current !== epoch) return;
        const start = ((raw % 1) + 1) % 1;
        flowDeep.setValue(start);
        deepLoop = Animated.loop(
          Animated.timing(flowDeep, {
            toValue: start + 1,
            duration: FLOW_DEEP_DURATION_MS,
            easing: Easing.linear,
            useNativeDriver: true,
          }),
        );
        deepLoop.start();
      });
      flowDust.stopAnimation((raw) => {
        if (disposed || flowEpochRef.current !== epoch) return;
        const start = ((raw % 1) + 1) % 1;
        flowDust.setValue(start);
        dustLoop = Animated.loop(
          Animated.timing(flowDust, {
            toValue: start + 1,
            duration: FLOW_DUST_DURATION_MS,
            easing: Easing.linear,
            useNativeDriver: true,
          }),
        );
        dustLoop.start();
      });
      stopFlow = () => {
        flowEpochRef.current += 1;
        deepLoop?.stop();
        dustLoop?.stop();
        deepLoop = undefined;
        dustLoop = undefined;
      };
    };

    const update = () => {
      if (disposed) return;
      activeRef.current = active;
      reducedRef.current = reduced;
      if (!active || reduced) {
        stopFlow?.();
        stopFlow = undefined;
        cancelDirector?.();
        cancelDirector = undefined;
        return;
      }
      if (moving) {
        cancelDirector?.();
        cancelDirector = undefined;
        startFlow();
        return;
      }
      stopFlow?.();
      stopFlow = undefined;
      if (!hasAgentAvatarRestingMotion(moodRef.current)) {
        cancelDirector?.();
        cancelDirector = undefined;
        return;
      }
      cancelDirector ??= scheduleAgentAvatarMotion(
        props.agentId,
        { rest, play },
        { avatarColor: props.avatarColor, mood: () => moodRef.current },
      );
    };
    const stateSubscription = AppState.addEventListener("change", (state) => {
      active = state === "active";
      update();
    });
    const motionSubscription = AccessibilityInfo.addEventListener(
      "reduceMotionChanged",
      (value) => {
        reduced = value;
        update();
      },
    );
    update();
    void AccessibilityInfo.isReduceMotionEnabled().then(
      (value) => {
        reduced = value;
        update();
      },
      () => {},
    );
    return () => {
      disposed = true;
      stateSubscription.remove();
      motionSubscription.remove();
      stopFlow?.();
      cancelDirector?.();
      rest();
    };
  }, [
    props.agentId,
    props.avatarColor,
    props.online,
    props.mood,
    moving,
    play,
    deep,
    dust,
    flowDeep,
    flowDust,
    swell,
    shake,
  ]);

  const layers = AGENT_ORB_IMAGES[agentOrb(props.agentId, props.avatarColor).name];
  const fill = { position: "absolute", width: props.size, height: props.size } as const;
  return (
    <Animated.View
      style={{
        width: props.size,
        height: props.size,
        flexShrink: 0,
        transform: [{ translateX: shake }, { scale: swell }],
      }}
    >
      <View
        style={[
          fill,
          { overflow: "hidden", borderRadius: props.size / 2 },
          props.online ? null : { opacity: 0.5 },
        ]}
      >
        <Animated.Image source={layers.deep} style={[fill, deepStyle]} accessible={false} />
        <Animated.Image source={layers.dust} style={[fill, dustStyle]} accessible={false} />
      </View>
      <Image source={layers.glass} style={fill} accessible={false} />
    </Animated.View>
  );
});
