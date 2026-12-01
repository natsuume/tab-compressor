import { updateExponentialAverage } from './auto-makeup';
import { clampDb, meanSquareToDb } from './level-math';

// ミキサー: コンプレッサー ON の各タブの音量を、全タブ共通の目標の音量 (ミキサー設定の targetLevelDb) に寄せる。
// 自動補正はそのタブの音量と目標の音量だけで決め、他のタブの音量・一時停止・タブの増減には依らない。
// 他のタブの音量から基準を決めると (以前の版は音が出ているタブの中央値)、1 つのタブが大きくなったり
// 一時停止したりしただけで、音量が変わっていないタブの補正まで上がるため。
// 自動補正は、下げる向きにはすぐに付いていき、上げる向きは 1 秒あたり autoGainRiseDbPerSec までに抑える
// (stepAutoBalanceGain)。音が出ていないタブは正の補正だけを 0 dB に戻す。
// 各タブのミキサーゲイン = 自動補正 (自動追従 ON のとき) + 手動オフセット。
// 自動追従 OFF のときは手動オフセットだけが掛かる、単純なタブ別ボリュームになる。
// 揃える音量 (バランス基準の音量) には手動 Makeup を含めない。手動 Makeup は自動 Makeup と同じく
// 基準に加算するオフセットなので、自動追従 ON でも「他のタブよりその dB だけ大きい・小さい」が残る。

// タブの音量は 2 つの速さの指数移動平均で測る。自動補正に使うのは遅い平均で、普段は長い時定数で
// 平均してコンテンツの細かな抑揚にゲインが揺れないようにする。速い平均と遅い平均の差が開いたときは
// 音量そのものが変わった (動画の切り替え・広告・場面転換など) とみなし、遅い平均も速い時定数で
// 追従させる (追従モード)。
// 差は、バランス基準の音量 (compressor 出力側) と、compressor 手前の入力の音量の両方で測る。
// compressor は音量の変化を縮めるため、バランス基準の音量だけでは、入力が 10 dB 変わっても差が
// 開始の閾値に届かないことがある。
// 音量が小さくなる方向の追従モードは、差が開いた状態が catchUpDropHoldSec (20 秒) 続いてから始める。
// それまでは遅い平均を更新しない (保留)。静かな区間でゲインを持ち上げると、元の音量に戻った
// 直後に大きすぎる音が出るため。雑談配信では、話し声が途切れて BGM だけが鳴る区間が 10〜20 秒ほど
// 続くことがあり、BGM は入力のゲートを超えるので無音としては扱えない。
// 保留の秒数が catchUpDropHoldSec に届いた時点で、直近の音量
// (速い平均より短い時定数の平均) が元の音量に戻っていれば追従モードに入らない。速い平均は戻るまでに
// 遅れるので、静かな区間が catchUpDropHoldSec の直前で終わると、戻った後に保留の秒数が届くことがあるため。
// 直近の音量をブロックの音量そのものにしないのは、ブロックごとの揺らぎが大きい話し声などで、戻った後の
// 小さいブロック 1 つで追従モードに入ってしまうため。
// 追従モード中は、速い平均が追従を始めた向き (大きくなる向き・小さくなる向き) にある間、遅い平均を
// ブロックの音量ではなく速い平均に向けて速い時定数で更新する。ブロックの音量に直接付いていくと、
// 追従の向きのブロックにだけ速く反応する整流になり、ばらつきの上側 (または下側) に偏るため。
// 速い平均が追従の向きと逆になったら (大きくなる向きの追従中に静かな区間が来たときなど) 追従モードを終え、
// 通常の判定 (小さくなる向きなら保留) に戻る。保留を経ずに遅い平均が下がることはない。
// 小さくなる向きの追従モードを始めるときは、直前の遅い平均を levelsBeforeDrop に覚えておき、その後の
// 大きくなる向きの追従モード中に速い平均が覚えた値の近く (catchUpEnterDb 以内) まで戻ったら、遅い平均を
// 覚えた値まで一度に戻す。保留より長い静かな区間の後に
// 元の音量へ戻ったとき、遅い平均が速い平均を追って戻るまで (0.5〜1 秒) の間、静かな区間の間に上げた補正の
// まま大きすぎる音が出るのを短くするため。覚えた値は戻した後も残し、最初に覚えてから
// levelsBeforeDropMemorySec (60 秒) を超えたら捨てる。
// 音源そのものが静かになった後で別の大きい音源に変わったときに、古い音量を戻さないため。
// 音が出ているとみなす時間 (soundingHoldSec) を超えて無音が続いたら、追従モードと保留をやめ、速い平均と
// 直近の音量を遅い平均の値に戻す。一時停止の前の状態を、再開した後に持ち越さないため。大きい場面で
// 一時停止したときに速い平均を残すと、元の音量で再開しても大きくなる向きの追従モードに入ってしまう。

// ミキサーの制御パラメータ。
export type MixerConfig = {
  // 遅い平均 (自動補正に使うタブの音量) の時定数 (秒)
  loudnessTimeConstantSec: number;
  // 速い平均の時定数 (秒)。追従モード中は、遅い平均もこの時定数で速い平均に向けて更新する
  fastLoudnessTimeConstantSec: number;
  // 速い平均と遅い平均の差 (dB) がこれを超えたら追従モードを始める
  catchUpEnterDb: number;
  // 追従モード中に、速い平均と遅い平均の差 (dB) がこれ未満に戻ったら追従モードを終える。
  // 遅い平均が速い平均を追うので、差が縮んだときには速い平均 (≒ 実際の音量) にも追いついている
  catchUpExitDb: number;
  // 音量が小さくなる方向の差が catchUpEnterDb を超えた状態が、この秒数続いたら追従モードを始める
  catchUpDropHoldSec: number;
  // 直近の音量の時定数 (秒)。保留の秒数が catchUpDropHoldSec に届いたときに、音量が元に戻っていないかの
  // 判定にだけ使う
  recentLoudnessTimeConstantSec: number;
  // 入力の RMS (dBFS) がこれ未満のブロックは無音として扱い、音量の平均を更新しない
  gateDb: number;
  // 最後に音が出てからこの秒数までは「音が出ているタブ」として自動補正を更新する
  soundingHoldSec: number;
  // 自動補正の下限 (dB)
  minAutoGainDb: number;
  // 自動補正の上限 (dB)
  maxAutoGainDb: number;
  // 自動補正を上げる向きの速さの上限 (dB/秒)。下げる向きには上限を設けない
  autoGainRiseDbPerSec: number;
  // 小さくなる向きの追従モードを始める直前の遅い平均 (levelsBeforeDrop) を覚えておく秒数。
  // 覚えてからこの秒数を超えたら捨てる
  levelsBeforeDropMemorySec: number;
  // 状態を初期化してからこの秒数までのブロックは平均に使わない。コンプレッサーを ON にした直後は
  // compressor 出力側の AnalyserNode の窓 (2048 サンプル) がまだ新しい音で埋まっておらず、
  // 実際より低い値を平均の初期値にしてしまうため
  warmupSec: number;
};

export const MIXER_CONFIG: MixerConfig = {
  loudnessTimeConstantSec: 5,
  fastLoudnessTimeConstantSec: 0.5,
  catchUpEnterDb: 5,
  catchUpExitDb: 0.5,
  catchUpDropHoldSec: 20,
  recentLoudnessTimeConstantSec: 0.15,
  gateDb: -50,
  soundingHoldSec: 3,
  minAutoGainDb: -12,
  maxAutoGainDb: 12,
  autoGainRiseDbPerSec: 0.5,
  levelsBeforeDropMemorySec: 60,
  warmupSec: 0.2,
};

// 追従モードの向き。rising は音量が大きくなる向き、falling は小さくなる向き。
export type CatchUpDirection = 'rising' | 'falling';

// 小さくなる向きの追従モードを始める直前の 2 つの遅い平均と、覚えてからの経過秒。
// 大きくなる向きの追従モードを始めたときに、遅い平均をこの値まで戻すために使う。
export type LevelsBeforeDrop = {
  loudnessDb: number;
  inputLoudnessDb: number;
  ageSec: number;
};

// タブ 1 つ分の音量の計測状態。
export type TabLoudnessState = {
  // バランス基準の音量 (dB) の遅い平均。自動補正に使う。未計測なら null
  loudnessDb: number | null;
  // バランス基準の音量 (dB) の速い平均。未計測なら null
  fastLoudnessDb: number | null;
  // 入力の音量 (dB) の遅い平均。追従モードの判定にだけ使う。未計測なら null
  inputLoudnessDb: number | null;
  // 入力の音量 (dB) の速い平均。追従モードの判定にだけ使う。未計測なら null
  fastInputLoudnessDb: number | null;
  // バランス基準の音量 (dB) の直近の音量。保留の満了時の判定にだけ使う。未計測なら null
  recentLoudnessDb: number | null;
  // 入力の音量 (dB) の直近の音量。保留の満了時の判定にだけ使う。未計測なら null
  recentInputLoudnessDb: number | null;
  // 追従モードの向き。追従モードでなければ null
  catchUpDirection: CatchUpDirection | null;
  // 小さくなる向きの追従モードを始める直前の遅い平均。覚えていなければ null
  levelsBeforeDrop: LevelsBeforeDrop | null;
  // 音量が小さくなる方向の差が開始の閾値を超えた状態が続いている秒数。0 より大きい間は保留中で、
  // 遅い平均を更新しない
  dropPendingSec: number;
  // 最後に入力がゲートを超えてからの経過秒
  silentSec: number;
  // 状態を初期化してからの経過秒 (warmupSec の判定に使う)
  elapsedSec: number;
};

// 未計測のタブは、一度も音が出ていない (経過秒が無限大) ものとして扱う。
export const INITIAL_TAB_LOUDNESS_STATE: TabLoudnessState = {
  loudnessDb: null,
  fastLoudnessDb: null,
  inputLoudnessDb: null,
  fastInputLoudnessDb: null,
  recentLoudnessDb: null,
  recentInputLoudnessDb: null,
  catchUpDirection: null,
  levelsBeforeDrop: null,
  dropPendingSec: 0,
  silentSec: Number.POSITIVE_INFINITY,
  elapsedSec: 0,
};

export type TabLoudnessMeasurement = {
  // 今回のブロックの入力 RMS (dBFS)。ゲート判定と追従モードの判定に使う
  inputDb: number;
  // 今回のブロックのバランス基準の音量 (dBFS)。compressor 出力が 0 で計測できなければ null
  balanceLevelDb: number | null;
  // 前回の計測からの経過秒。平均の更新に使う (呼び出し側が上限を設けている)
  dtSec: number;
  // 無音の経過秒 (silentSec) と、levelsBeforeDrop の経過秒に足す秒数。省略時は dtSec。呼び出し側は
  // dtSec より大きい上限で抑えた実際の経過秒を渡す。タイマーが間引かれて tick の間隔が空いたときも、
  // 無音が続いた時間や覚えてからの時間を実際の時間に近い値で数えるため
  silenceDtSec?: number;
};

// 計測値 1 ブロック分でタブの音量の状態を更新し、新しい状態オブジェクトを返す (引数は変更しない)。
// どの場合も elapsedSec に dtSec を足す。そのうえで上から順に判定する。
// 1. 足した後の elapsedSec が config.warmupSec 未満なら、それ以外のフィールドは据え置く
// 2. 以降はどの場合も、levelsBeforeDrop を ageLevelsBeforeDrop で silenceDtSec (省略時は dtSec) 秒分古くする。
//    タイマーが間引かれても、silentSec と同じく実際の時間に近い秒数で数えるため
// 3. inputDb が config.gateDb 未満なら、silentSec に silenceDtSec (省略時は dtSec) を足す。足した後の silentSec が
//    config.soundingHoldSec を超えたら catchUpDirection を null、dropPendingSec を 0 に戻し、
//    fastLoudnessDb と recentLoudnessDb を loudnessDb、fastInputLoudnessDb と recentInputLoudnessDb を
//    inputLoudnessDb の値にする。それ以外のフィールドは据え置く
// 4. balanceLevelDb が null なら、それ以外のフィールドは据え置く
// 5. それ以外は次の順に更新し、silentSec を 0 に戻す
//    a. 2 つの速い平均を config.fastLoudnessTimeConstantSec で、2 つの直近の音量を
//       config.recentLoudnessTimeConstantSec で更新する。fastLoudnessDb と recentLoudnessDb は
//       balanceLevelDb、fastInputLoudnessDb と recentInputLoudnessDb は inputDb の平均
//    b. decideCatchUp で catchUpDirection と dropPendingSec を決める (更新後の速い平均と直近の音量を渡す)
//    c. 小さくなる向きの追従モードを始めた (state.catchUpDirection が falling 以外で、b が falling) ときは、
//       levelsBeforeDrop が null なら更新前の 2 つの遅い平均を覚える (経過秒 0)。覚えていれば上書きしない
//    d. dropPendingSec が 0 より大きければ (保留中)、2 つの遅い平均は据え置く。
//       そうでなければ、updateSlowAverage で loudnessDb (balanceLevelDb と fastLoudnessDb から) と
//       inputLoudnessDb (inputDb と fastInputLoudnessDb から) を更新する
//    e. b が rising (大きくなる向きの追従モード中) で levelsBeforeDrop があり、更新後の速い平均が覚えた値の
//       近くまで戻っていれば (isBackToLevelsBeforeDrop)、restoreLevelsBeforeDrop で 2 つの遅い平均を覚えた値
//       まで戻す。levelsBeforeDrop は捨てずに残し、経過秒が config.levelsBeforeDropMemorySec を超えるまで使う
export const stepTabLoudness = (
  state: TabLoudnessState,
  measurement: TabLoudnessMeasurement,
  config: MixerConfig = MIXER_CONFIG,
): TabLoudnessState => {
  const { inputDb, balanceLevelDb, dtSec, silenceDtSec = dtSec } = measurement;
  const elapsedSec = state.elapsedSec + dtSec;
  if (elapsedSec < config.warmupSec) {
    return { ...state, elapsedSec };
  }
  const agedLevelsBeforeDrop = ageLevelsBeforeDrop(state.levelsBeforeDrop, silenceDtSec, config);
  if (inputDb < config.gateDb) {
    const silentSec = state.silentSec + silenceDtSec;
    if (silentSec > config.soundingHoldSec) {
      return {
        ...state,
        levelsBeforeDrop: agedLevelsBeforeDrop,
        silentSec,
        elapsedSec,
        catchUpDirection: null,
        dropPendingSec: 0,
        fastLoudnessDb: state.loudnessDb,
        fastInputLoudnessDb: state.inputLoudnessDb,
        recentLoudnessDb: state.loudnessDb,
        recentInputLoudnessDb: state.inputLoudnessDb,
      };
    }
    return { ...state, levelsBeforeDrop: agedLevelsBeforeDrop, silentSec, elapsedSec };
  }
  if (balanceLevelDb === null) {
    return { ...state, levelsBeforeDrop: agedLevelsBeforeDrop, elapsedSec };
  }
  const fastTimeConstantSec = config.fastLoudnessTimeConstantSec;
  const fastLoudnessDb = updateExponentialAverage(
    state.fastLoudnessDb,
    balanceLevelDb,
    dtSec,
    fastTimeConstantSec,
  );
  const fastInputLoudnessDb = updateExponentialAverage(
    state.fastInputLoudnessDb,
    inputDb,
    dtSec,
    fastTimeConstantSec,
  );
  const recentTimeConstantSec = config.recentLoudnessTimeConstantSec;
  const recentLoudnessDb = updateExponentialAverage(
    state.recentLoudnessDb,
    balanceLevelDb,
    dtSec,
    recentTimeConstantSec,
  );
  const recentInputLoudnessDb = updateExponentialAverage(
    state.recentInputLoudnessDb,
    inputDb,
    dtSec,
    recentTimeConstantSec,
  );
  const { catchUpDirection, dropPendingSec } = decideCatchUp(
    state,
    { fastLoudnessDb, fastInputLoudnessDb, recentLoudnessDb, recentInputLoudnessDb },
    dtSec,
    config,
  );
  const startsFalling = state.catchUpDirection !== 'falling' && catchUpDirection === 'falling';
  const next = {
    fastLoudnessDb,
    fastInputLoudnessDb,
    recentLoudnessDb,
    recentInputLoudnessDb,
    catchUpDirection,
    levelsBeforeDrop: startsFalling
      ? rememberLevelsBeforeDrop(agedLevelsBeforeDrop, state)
      : agedLevelsBeforeDrop,
    dropPendingSec,
    silentSec: 0,
    elapsedSec,
  };
  if (dropPendingSec > 0) {
    return { ...next, loudnessDb: state.loudnessDb, inputLoudnessDb: state.inputLoudnessDb };
  }
  const updated = {
    ...next,
    loudnessDb: updateSlowAverage(
      catchUpDirection,
      state.loudnessDb,
      fastLoudnessDb,
      balanceLevelDb,
      dtSec,
      config,
    ),
    inputLoudnessDb: updateSlowAverage(
      catchUpDirection,
      state.inputLoudnessDb,
      fastInputLoudnessDb,
      inputDb,
      dtSec,
      config,
    ),
  };
  const backToLevelsBeforeDrop =
    catchUpDirection === 'rising'
    && isBackToLevelsBeforeDrop(
      updated.levelsBeforeDrop,
      { fastLoudnessDb, fastInputLoudnessDb },
      config,
    );
  return backToLevelsBeforeDrop ? restoreLevelsBeforeDrop(updated) : updated;
};

// stepTabLoudness の手順 2。覚えた値の経過秒に elapsedSec を足し、config.levelsBeforeDropMemorySec を超えたら
// null を返す。覚えていなければ (null) null のまま。
const ageLevelsBeforeDrop = (
  levelsBeforeDrop: LevelsBeforeDrop | null,
  elapsedSec: number,
  config: MixerConfig,
): LevelsBeforeDrop | null => {
  if (levelsBeforeDrop === null) return null;
  const ageSec = levelsBeforeDrop.ageSec + elapsedSec;
  return ageSec > config.levelsBeforeDropMemorySec ? null : { ...levelsBeforeDrop, ageSec };
};

// stepTabLoudness の手順 5-c。すでに覚えていればその値を残し (静かな区間がさらに静かになって 2 回目の
// 追従を始めても、最初の音量に戻せるようにする)、覚えていなければ更新前の 2 つの遅い平均を覚える。
// 遅い平均のどちらかが未計測 (null) なら覚えない。
const rememberLevelsBeforeDrop = (
  levelsBeforeDrop: LevelsBeforeDrop | null,
  state: TabLoudnessState,
): LevelsBeforeDrop | null => {
  if (levelsBeforeDrop !== null) return levelsBeforeDrop;
  if (state.loudnessDb === null || state.inputLoudnessDb === null) return null;
  return { loudnessDb: state.loudnessDb, inputLoudnessDb: state.inputLoudnessDb, ageSec: 0 };
};

// stepTabLoudness の手順 5-e の判定。覚えた値があり、更新後の速い平均と覚えた値の差が、入力
// (fastInputLoudnessDb - 覚えた inputLoudnessDb) とバランス基準 (fastLoudnessDb - 覚えた loudnessDb) の
// どちらでも -config.catchUpEnterDb 以上なら true。
// 音量が覚えた値の近くまで戻っていないのに戻すと、遅い平均が実際の音量より catchUpEnterDb を超えて大きくなり、
// 小さくなる向きの保留 (catchUpDropHoldSec) の間そのまま小さく鳴るため、差を確かめる。戻す処理は 2 つの
// 遅い平均の両方に掛けるので、どちらの差も確かめる。直近の音量 (時定数 0.15 秒) ではなく速い平均
// (時定数 0.5 秒) で確かめるのは、静かな区間の途中の短い大きな音や、揺らぎのピークだけで戻さないため。
const isBackToLevelsBeforeDrop = (
  levelsBeforeDrop: LevelsBeforeDrop | null,
  fast: { fastLoudnessDb: number; fastInputLoudnessDb: number },
  config: MixerConfig,
): boolean => {
  if (levelsBeforeDrop === null) return false;
  const minDifferenceDb = -config.catchUpEnterDb;
  return (
    fast.fastInputLoudnessDb - levelsBeforeDrop.inputLoudnessDb >= minDifferenceDb
    && fast.fastLoudnessDb - levelsBeforeDrop.loudnessDb >= minDifferenceDb
  );
};

// stepTabLoudness の手順 5-e。覚えた値があれば、2 つの遅い平均をそれぞれ覚えた値と今の値の大きい方にする
// (今の値の方が大きければ下げない)。覚えていなければ state をそのまま返す。
// 覚えた値は捨てずに残す。戻した後に次の小さくなる向きの追従を始めても上書きしないので、最初に覚えた時点から
// levelsBeforeDropMemorySec を超えたら必ず捨てる。戻した値を経過秒 0 で覚え直すと、静かな音源に大きい音が
// ときどき入るときに古い音量が残り続けるため。
const restoreLevelsBeforeDrop = (state: TabLoudnessState): TabLoudnessState => {
  const { levelsBeforeDrop } = state;
  if (levelsBeforeDrop === null) return state;
  return {
    ...state,
    loudnessDb: Math.max(state.loudnessDb ?? Number.NEGATIVE_INFINITY, levelsBeforeDrop.loudnessDb),
    inputLoudnessDb: Math.max(
      state.inputLoudnessDb ?? Number.NEGATIVE_INFINITY,
      levelsBeforeDrop.inputLoudnessDb,
    ),
  };
};

// stepTabLoudness の手順 5-d。遅い平均 slowDb を 1 ブロック分更新した値を返す。
// - slowDb が未計測 (null) なら sampleDb をそのまま返す
// - 追従モード中で、更新後の速い平均 fastDb が追従の向きにある (rising なら slowDb より大きい、
//   falling なら小さい) ときは、fastDb に向けて config.fastLoudnessTimeConstantSec で更新する
// - それ以外は、sampleDb に向けて config.loudnessTimeConstantSec で更新する
const updateSlowAverage = (
  catchUpDirection: CatchUpDirection | null,
  slowDb: number | null,
  fastDb: number,
  sampleDb: number,
  dtSec: number,
  config: MixerConfig,
): number => {
  if (slowDb === null) return sampleDb;
  const fastTowardDirection =
    catchUpDirection !== null && (catchUpDirection === 'rising' ? fastDb > slowDb : fastDb < slowDb);
  if (fastTowardDirection) {
    return updateExponentialAverage(slowDb, fastDb, dtSec, config.fastLoudnessTimeConstantSec);
  }
  return updateExponentialAverage(slowDb, sampleDb, dtSec, config.loudnessTimeConstantSec);
};

type CatchUpDecision = { catchUpDirection: CatchUpDirection | null; dropPendingSec: number };

// decideCatchUp に渡す、今回のブロックで更新した後の速い平均と直近の音量。
type CatchUpLevels = {
  fastLoudnessDb: number;
  fastInputLoudnessDb: number;
  recentLoudnessDb: number;
  recentInputLoudnessDb: number;
};

// 入力の音量の差とバランス基準の音量の差のうち、絶対値の大きい方を返す (同じなら入力の音量の差)。
const pickLargerDifference = (inputDifferenceDb: number, balanceDifferenceDb: number): number =>
  Math.abs(inputDifferenceDb) >= Math.abs(balanceDifferenceDb)
    ? inputDifferenceDb
    : balanceDifferenceDb;

// stepTabLoudness の手順 5-b。更新後の速い平均と更新前の遅い平均の差で、追従モードにするかを決める。
// 差は、バランス基準の音量の差 (fastLoudnessDb - loudnessDb) と入力の音量の差
// (fastInputLoudnessDb - inputLoudnessDb) のうち、絶対値の大きい方を使う。上から順に判定する。
// 1. 遅い平均のどちらかが未計測 (null) なら、追従モードにせず保留もしない
// 2. 追従モード中で、差の符号が追従の向きと同じ (rising なら正、falling なら負) かつ絶対値が
//    config.catchUpExitDb 以上なら、追従モードを続ける (保留はしない)。そうでなければ追従モードを終えて、
//    3 以降の判定に進む
// 3. 差の絶対値が config.catchUpEnterDb 以下なら、追従モードにせず保留もやめる
// 4. 差が正 (音量が大きくなる向き) なら、すぐに rising の追従モードにする
// 5. 差が負 (小さくなる向き) なら dropPendingSec に dtSec を足す。config.catchUpDropHoldSec に
//    届かなければ保留を続ける。届いたときは、直近の音量と遅い平均の差 (recentInputLoudnessDb -
//    inputLoudnessDb と recentLoudnessDb - loudnessDb のうち絶対値の大きい方) が -config.catchUpEnterDb
//    未満なら falling の追従モードにし (dropPendingSec は 0 に戻す)、そうでなければ (直近の音量が
//    戻っていれば) 保留を続ける
// 開始 (catchUpEnterDb) と終了 (catchUpExitDb) で閾値を分け、差が開始の閾値を下回った時点で
// 追従モードを抜けて、残りの差を遅い時定数で詰めることにならないようにする。
const decideCatchUp = (
  state: TabLoudnessState,
  levels: CatchUpLevels,
  dtSec: number,
  config: MixerConfig,
): CatchUpDecision => {
  if (state.loudnessDb === null || state.inputLoudnessDb === null) {
    return { catchUpDirection: null, dropPendingSec: 0 };
  }
  const differenceDb = pickLargerDifference(
    levels.fastInputLoudnessDb - state.inputLoudnessDb,
    levels.fastLoudnessDb - state.loudnessDb,
  );
  if (state.catchUpDirection !== null) {
    const followsDirection =
      state.catchUpDirection === 'rising' ? differenceDb > 0 : differenceDb < 0;
    if (followsDirection && Math.abs(differenceDb) >= config.catchUpExitDb) {
      return { catchUpDirection: state.catchUpDirection, dropPendingSec: 0 };
    }
  }
  if (Math.abs(differenceDb) <= config.catchUpEnterDb) {
    return { catchUpDirection: null, dropPendingSec: 0 };
  }
  if (differenceDb > 0) {
    return { catchUpDirection: 'rising', dropPendingSec: 0 };
  }
  const dropPendingSec = state.dropPendingSec + dtSec;
  if (dropPendingSec < config.catchUpDropHoldSec) {
    return { catchUpDirection: null, dropPendingSec };
  }
  const recentDifferenceDb = pickLargerDifference(
    levels.recentInputLoudnessDb - state.inputLoudnessDb,
    levels.recentLoudnessDb - state.loudnessDb,
  );
  if (recentDifferenceDb < -config.catchUpEnterDb) {
    return { catchUpDirection: 'falling', dropPendingSec: 0 };
  }
  return { catchUpDirection: null, dropPendingSec };
};

// 「音が出ているタブ」か (自動補正を目標に向けて更新するか) を返す。
// loudnessDb が計測済みで、silentSec が config.soundingHoldSec 以下なら true。
export const isTabSounding = (
  state: TabLoudnessState,
  config: MixerConfig = MIXER_CONFIG,
): boolean => state.loudnessDb !== null && state.silentSec <= config.soundingHoldSec;

export type AutoBalanceGainInput = {
  // 前回の tick までの自動補正 (dB)
  gainDb: number;
  // タブの音量 (stepTabLoudness の遅い平均)。未計測なら null
  loudnessDb: number | null;
  // 音が出ているタブか (isTabSounding の結果)
  sounding: boolean;
  // 目標の音量 (dBFS)。ミキサー設定の targetLevelDb
  targetLevelDb: number;
  // 前回の tick からの経過秒
  dtSec: number;
};

// タブ 1 つ分の自動補正を 1 tick 分進めた値 (dB) を返す。補正はそのタブの音量と目標の音量だけで決まり、
// 他のタブの音量・一時停止・タブの増減には影響されない。上から順に判定する。
// 1. sounding が false、または loudnessDb が null なら、正の補正だけを 0 に戻し (Math.min(gainDb, 0))、
//    負の補正は据え置く。一時停止の後に大きい音で再開したときに、据え置いた正の補正で大きすぎる音を
//    出さないため
// 2. 目標の補正 = clamp(targetLevelDb - loudnessDb, config.minAutoGainDb, config.maxAutoGainDb)
// 3. 目標の補正が gainDb 以下なら、目標の補正をそのまま返す (下げる向きはすぐに付いていく)
// 4. それ以外は、gainDb + config.autoGainRiseDbPerSec × dtSec と目標の補正のうち小さい方を返す
//    (上げる向きは 1 秒あたり autoGainRiseDbPerSec までに抑え、目標の補正は追い越さない)
// 状態を初期化した直後も、呼び出し側が gainDb を 0 にして渡すので、目標の補正が正なら 0 dB から
// 上限の速さで上がっていく。
export const stepAutoBalanceGain = (
  input: AutoBalanceGainInput,
  config: MixerConfig = MIXER_CONFIG,
): number => {
  const { gainDb, loudnessDb, sounding, targetLevelDb, dtSec } = input;
  if (!sounding || loudnessDb === null) return Math.min(gainDb, 0);
  const targetGainDb = clampDb(
    targetLevelDb - loudnessDb,
    config.minAutoGainDb,
    config.maxAutoGainDb,
  );
  if (targetGainDb <= gainDb) return targetGainDb;
  return Math.min(targetGainDb, gainDb + config.autoGainRiseDbPerSec * dtSec);
};

export type BalanceLevelInput = {
  // compressor 出力 (makeupGain 手前) の平均二乗
  compressedMeanSquare: number;
  // makeupGain の静的補正
  staticCompensationDb: number;
  // 自動 Makeup のゲイン。動作していなければ null (0 dB として扱う)
  autoMakeupDb: number | null;
};

// バランス基準の音量 (dBFS) を、compressor 出力の計測値に静的補正と自動 Makeup のゲインを足して求める。
// 手動 Makeup は基準に加算するオフセットとして残すため含めない (ファイル冒頭のコメントを参照)。
// meanSquareToDb(compressedMeanSquare) + staticCompensationDb + (autoMakeupDb ?? 0)
// compressedMeanSquare が 0 以下なら計測できないものとして null を返す
// (DB_FLOOR に丸めた値を音量として平均に入れないため)。
export const estimateBalanceLevelDb = (input: BalanceLevelInput): number | null => {
  if (input.compressedMeanSquare <= 0) return null;
  return (
    meanSquareToDb(input.compressedMeanSquare)
    + input.staticCompensationDb
    + (input.autoMakeupDb ?? 0)
  );
};

// mixerGain に設定するゲイン (dB) を返す。
// 自動追従 ON なら自動補正 + 手動オフセット、OFF なら手動オフセットのみ。
export const computeMixerGainDb = (
  autoBalanceGainDb: number,
  offsetDb: number,
  autoBalance: boolean,
): number => (autoBalance ? autoBalanceGainDb : 0) + offsetDb;
