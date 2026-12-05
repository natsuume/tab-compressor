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
// 音が出ているとみなす時間 (soundingHoldSec) を超えて無音が続いたら、追従モードと保留をやめ、速い平均と
// 直近の音量を遅い平均の値に戻す。一時停止の前の状態を、再開した後に持ち越さないため。大きい場面で
// 一時停止したときに速い平均を残すと、元の音量で再開しても大きくなる向きの追従モードに入ってしまう。
// 大きくなる向きの追従モードに入ったときは、その直前の 2 つの遅い平均と自動補正を覚える (levelsBeforeRise)。
// 悲鳴などの短い大きな音が終わり、音量が覚えた値の近くまで戻ったら、遅い平均と自動補正を覚えた値に戻す。
// 戻さないと、大きな音に合わせて上げた遅い平均が小さくなる向きの保留 (20 秒) で据え置かれ、自動補正も
// 上げる向きの速さの上限でしか戻らないため、大きな音の後に 30 秒ほど小さく鳴り続ける。
// 覚えた値は、覚えてから levelsBeforeRiseMemorySec (10 秒) で捨てる。それまでは新しく覚えず、戻し終えた後に
// 再び大きくなったときは、10 秒の数え方は続けたまま、その直前の値で覚え直す。
// 大きい音源が短い間隔で元の音量に戻ることを繰り返す場合に、戻すたびに補正を上げ下げし続けないため。
// ただし 10 秒を過ぎた時点で大きな音の途中なら、覚えた音量の近くで鳴っていた時間の方が長い間は残す。
// 悲鳴が 10 秒前後の間隔で続くときに、2 回目の悲鳴の途中で捨てて戻せなくならないようにするため。
// 小さくなる向きの追従モードに入った後は、次に大きくなる向きの追従モードに入る 1 回を元の音量への戻りとして
// 扱い、その直前の値を覚えない (nextRiseIsReturn)。BGM だけが鳴る区間が 20 秒を超えた後に短い発言が続くと、
// 発言は悲鳴と同じ「短い大きな音」に見える。覚えると発言のたびに BGM の音量に合わせた補正へ戻し、次の発言の
// 出だしが大きく鳴り続けるため。その代わり、静かな音源に変わった後の最初の悲鳴は戻さない。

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
  // 大きくなる向きの追従モードに入る直前の値 (levelsBeforeRise) を覚えておく秒数。覚えてからこの秒数以内に
  // 音量が覚えた値の近くまで戻ったら、遅い平均と自動補正を覚えた値に戻す (この秒数を過ぎた後も残す場合は
  // ageLevelsBeforeRise を参照)
  levelsBeforeRiseMemorySec: number;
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
  levelsBeforeRiseMemorySec: 10,
  gateDb: -50,
  soundingHoldSec: 3,
  minAutoGainDb: -12,
  maxAutoGainDb: 12,
  autoGainRiseDbPerSec: 0.5,
  warmupSec: 0.2,
};

// 追従モードの向き。rising は音量が大きくなる向き、falling は小さくなる向き。
export type CatchUpDirection = 'rising' | 'falling';

// 大きくなる向きの追従モードに入る直前の値 (TabLoudnessState.levelsBeforeRise)。
export type LevelsBeforeRise = {
  // バランス基準の音量 (dB) の遅い平均
  loudnessDb: number;
  // 入力の音量 (dB) の遅い平均
  inputLoudnessDb: number;
  // 自動補正 (dB)
  autoBalanceGainDb: number;
  // 覚えてからの経過秒
  elapsedSec: number;
  // 覚えてから、音量が覚えた値より大きかった秒数 (assessRaiseAboveLevelsBeforeRise の loud の間)
  raisedSec: number;
  // 大きくなる向きの追従モードに入ってから、まだ戻していないか。戻したら false にし、次に大きくなる向きの
  // 追従モードに入ったら true に戻す
  awaitingRevert: boolean;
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
  // 音量が小さくなる方向の差が開始の閾値を超えた状態が続いている秒数。0 より大きい間は保留中で、
  // 遅い平均を更新しない
  dropPendingSec: number;
  // 最後に入力がゲートを超えてからの経過秒
  silentSec: number;
  // 状態を初期化してからの経過秒 (warmupSec の判定に使う)
  elapsedSec: number;
  // 大きくなる向きの追従モードに入る直前の値。覚えていなければ null
  levelsBeforeRise: LevelsBeforeRise | null;
  // 次に大きくなる向きの追従モードに入ったときを、元の音量への戻りとして扱うか (levelsBeforeRise を覚えない)。
  // 小さくなる向きの追従モードに入ったときに true にし、大きくなる向きの追従モードに入ったときに false に戻す
  nextRiseIsReturn: boolean;
  // 最後に大きくなる向きの追従モードに入ってからの秒数 (silenceDtSec で数える)。入ったことが無ければ無限大
  sinceRiseSec: number;
  // 大きい音量で鳴っていた時間の方が長いまま覚えた値を捨ててから (ageLevelsBeforeRise の discardedAsLouder)、
  // 次に大きくなる向きの追従モードに入ったときを元の音量への戻りとして扱う残り秒数 (silenceDtSec で減らす)。
  // 0 より大きい間は levelsBeforeRise を覚えない。大きくなる向きの追従モードに入ったら 0 に戻す
  louderReturnSec: number;
  // この更新で遅い平均を levelsBeforeRise の値に戻したときの、戻す先の自動補正 (dB)。戻していなければ null。
  // 呼び出し側は stepAutoBalanceGain に渡す
  revertToGainDb: number | null;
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
  dropPendingSec: 0,
  silentSec: Number.POSITIVE_INFINITY,
  elapsedSec: 0,
  levelsBeforeRise: null,
  nextRiseIsReturn: false,
  sinceRiseSec: Number.POSITIVE_INFINITY,
  louderReturnSec: 0,
  revertToGainDb: null,
};

export type TabLoudnessMeasurement = {
  // 今回のブロックの入力 RMS (dBFS)。ゲート判定と追従モードの判定に使う
  inputDb: number;
  // 今回のブロックのバランス基準の音量 (dBFS)。compressor 出力が 0 で計測できなければ null
  balanceLevelDb: number | null;
  // 前回の計測からの経過秒。平均の更新に使う (呼び出し側が上限を設けている)
  dtSec: number;
  // 無音の経過秒 (silentSec) と、小さくなる向きの保留の秒数 (dropPendingSec) に足す秒数。省略時は dtSec。
  // 呼び出し側は dtSec より大きい上限で抑えた実際の経過秒を渡す。タイマーが間引かれて tick の間隔が
  // 空いたときも、無音や保留が続いた時間を実際の時間に近い値で数えるため
  silenceDtSec?: number;
  // 前回の tick までの自動補正 (dB)。大きくなる向きの追従モードに入るときに、戻す先の補正として覚える
  autoBalanceGainDb: number;
};

// 計測値 1 ブロック分でタブの音量の状態を更新し、新しい状態オブジェクトを返す (引数は変更しない)。
// どの場合も elapsedSec に dtSec、sinceRiseSec に silenceDtSec を足し、revertToGainDb を null にし、
// ageLevelsBeforeRise で覚えた値 (levelsBeforeRise) の経過秒を進める。louderReturnSec は、discardedAsLouder なら
// config.levelsBeforeRiseMemorySec にし、そうでなければ silenceDtSec だけ減らす (0 未満にはしない)。
// そのうえで上から順に判定する。
// 1. 足した後の elapsedSec が config.warmupSec 未満なら、それ以外のフィールドは据え置く
// 2. inputDb が config.gateDb 未満なら、silentSec に silenceDtSec (省略時は dtSec) を足す。足した後の silentSec が
//    config.soundingHoldSec を超えたら catchUpDirection を null、dropPendingSec を 0 に戻し、
//    fastLoudnessDb と recentLoudnessDb を loudnessDb、fastInputLoudnessDb と recentInputLoudnessDb を
//    inputLoudnessDb の値にする。覚えた値の自動補正は正の分を 0 dB に戻す (一時停止の後は正の補正を
//    0 dB から上げ直す stepAutoBalanceGain に合わせる)。それ以外のフィールドは据え置く
// 3. balanceLevelDb が null なら、それ以外のフィールドは据え置く
// 4. それ以外は次の順に更新し、silentSec を 0 に戻す
//    a. 2 つの速い平均を config.fastLoudnessTimeConstantSec で、2 つの直近の音量を
//       config.recentLoudnessTimeConstantSec で更新する。fastLoudnessDb と recentLoudnessDb は
//       balanceLevelDb、fastInputLoudnessDb と recentInputLoudnessDb は inputDb の平均
//    b. revertToLevelsBeforeRise で、大きな音が終わって音量が戻ったかを判定する。戻っていれば、2 つの
//       遅い平均を覚えた値に戻し、追従モードと保留をやめた状態を以降の判定に使い、revertToGainDb に
//       覚えた自動補正を入れる
//    c. decideCatchUp で catchUpDirection と dropPendingSec を決める (b の後の状態、更新後の速い平均と
//       直近の音量、保留の秒数に足す silenceDtSec を渡す)
//    d. rememberLevelsBeforeRise で、大きくなる向きの追従モードに入る直前の値を覚え、
//       updateRiseReturnTracking で nextRiseIsReturn と sinceRiseSec を更新する
//    e. dropPendingSec が 0 より大きければ (保留中)、2 つの遅い平均は b の後の値のまま据え置く。
//       そうでなければ、updateSlowAverage で loudnessDb (balanceLevelDb と fastLoudnessDb から) と
//       inputLoudnessDb (inputDb と fastInputLoudnessDb から) を更新する
export const stepTabLoudness = (
  state: TabLoudnessState,
  measurement: TabLoudnessMeasurement,
  config: MixerConfig = MIXER_CONFIG,
): TabLoudnessState => {
  const { inputDb, balanceLevelDb, dtSec, silenceDtSec = dtSec, autoBalanceGainDb } = measurement;
  const elapsedSec = state.elapsedSec + dtSec;
  const { levelsBeforeRise, discardedAsLouder } = ageLevelsBeforeRise(state, silenceDtSec, config);
  const carried = {
    ...state,
    elapsedSec,
    levelsBeforeRise,
    sinceRiseSec: state.sinceRiseSec + silenceDtSec,
    louderReturnSec: discardedAsLouder
      ? config.levelsBeforeRiseMemorySec
      : Math.max(0, state.louderReturnSec - silenceDtSec),
    revertToGainDb: null,
  };
  if (elapsedSec < config.warmupSec) {
    return carried;
  }
  if (inputDb < config.gateDb) {
    const silentSec = state.silentSec + silenceDtSec;
    if (silentSec > config.soundingHoldSec) {
      return {
        ...carried,
        silentSec,
        catchUpDirection: null,
        dropPendingSec: 0,
        fastLoudnessDb: state.loudnessDb,
        fastInputLoudnessDb: state.inputLoudnessDb,
        recentLoudnessDb: state.loudnessDb,
        recentInputLoudnessDb: state.inputLoudnessDb,
        levelsBeforeRise:
          levelsBeforeRise === null
            ? null
            : {
              ...levelsBeforeRise,
              autoBalanceGainDb: Math.min(levelsBeforeRise.autoBalanceGainDb, 0),
            },
      };
    }
    return { ...carried, silentSec };
  }
  if (balanceLevelDb === null) {
    return carried;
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
  const levels = { fastLoudnessDb, fastInputLoudnessDb, recentLoudnessDb, recentInputLoudnessDb };
  const current = { ...state, levelsBeforeRise, louderReturnSec: carried.louderReturnSec };
  const reverted = revertToLevelsBeforeRise(current, levels, config);
  const base = reverted ?? current;
  const { catchUpDirection, dropPendingSec } = decideCatchUp(base, levels, silenceDtSec, config);
  const next = {
    ...levels,
    catchUpDirection,
    dropPendingSec,
    silentSec: 0,
    elapsedSec,
    levelsBeforeRise: rememberLevelsBeforeRise(base, catchUpDirection, autoBalanceGainDb),
    ...updateRiseReturnTracking(base, catchUpDirection, carried.sinceRiseSec, config),
    revertToGainDb: reverted === null ? null : (levelsBeforeRise?.autoBalanceGainDb ?? null),
  };
  if (dropPendingSec > 0) {
    return { ...next, loudnessDb: base.loudnessDb, inputLoudnessDb: base.inputLoudnessDb };
  }
  return {
    ...next,
    loudnessDb: updateSlowAverage(
      catchUpDirection,
      base.loudnessDb,
      fastLoudnessDb,
      balanceLevelDb,
      dtSec,
      config,
    ),
    inputLoudnessDb: updateSlowAverage(
      catchUpDirection,
      base.inputLoudnessDb,
      fastInputLoudnessDb,
      inputDb,
      dtSec,
      config,
    ),
  };
};

// 大きな音の途中か、大きな音の後に遅い平均を戻す前かを返す。
// - loud: state の速い平均と遅い平均のどれかが、覚えた値 + config.catchUpEnterDb より大きい (大きな音の途中か、
//   大きな音で上がった遅い平均を戻す前)
// - raised: loud か、覚えた値の awaitingRevert が true (まだ戻していない) で、2 つの遅い平均のどちらかが、
//   覚えた値 + config.catchUpExitDb より大きい (revertToLevelsBeforeRise が戻す対象にする上がり方)
// ageLevelsBeforeRise は、大きい音量で鳴っていた秒数 (raisedSec) を loud の間だけ数え、覚えておく秒数を過ぎた後に
// 残すかを raised で決める。raised に小さな上がりを含めるのは、遅い平均が 5 dB 未満しか上がらなかった短い大きな音が
// 覚えておく秒数の終わり近くに来たときに、戻す前に覚えた値を捨てないため。raisedSec に含めないのは、戻す前に
// 遅い平均が少しだけ高いまま留まった時間を、大きい音量で鳴っていた時間として数えないため。
const assessRaiseAboveLevelsBeforeRise = (
  state: TabLoudnessState,
  before: LevelsBeforeRise,
  config: MixerConfig,
): { loud: boolean; raised: boolean } => {
  const exceeds = (valueDb: number | null, beforeDb: number, marginDb: number): boolean =>
    valueDb !== null && valueDb > beforeDb + marginDb;
  const enterDb = config.catchUpEnterDb;
  const loud =
    exceeds(state.fastLoudnessDb, before.loudnessDb, enterDb)
    || exceeds(state.loudnessDb, before.loudnessDb, enterDb)
    || exceeds(state.fastInputLoudnessDb, before.inputLoudnessDb, enterDb)
    || exceeds(state.inputLoudnessDb, before.inputLoudnessDb, enterDb);
  const exitDb = config.catchUpExitDb;
  const awaitingRevert =
    before.awaitingRevert
    && (exceeds(state.loudnessDb, before.loudnessDb, exitDb)
      || exceeds(state.inputLoudnessDb, before.inputLoudnessDb, exitDb));
  return { loud, raised: loud || awaitingRevert };
};

// ageLevelsBeforeRise の結果。
type AgedLevelsBeforeRise = {
  // 経過秒を進めた覚えた値。捨てたら null
  levelsBeforeRise: LevelsBeforeRise | null;
  // 戻し終えて、遅い平均が覚えた値の近くにある (戻した後にまだ上がっていない) のに、大きい音量で鳴っていた
  // 時間の方が長いまま捨てたか。大きい音源が短い間だけ元の音量に戻ることを繰り返していたことを表す
  discardedAsLouder: boolean;
};

// state の覚えた値 (levelsBeforeRise) の経過秒を silenceDtSec だけ進めた値を返す。覚えていなければ null のまま。
// 更新前の state が assessRaiseAboveLevelsBeforeRise の loud なら、raisedSec にも silenceDtSec を足す。
// 足した後の経過秒が config.levelsBeforeRiseMemorySec を超えたら、次の両方を満たす間だけ残し、それ以外は
// 捨てて null を返す。
// - 更新前の state が assessRaiseAboveLevelsBeforeRise の raised (大きな音の途中か、戻す前)
// - raisedSec が経過秒の半分以下 (覚えた音量の近くで鳴っていた時間の方が長い)
// 悲鳴が 10 秒前後の間隔で続くときに、2 回目の悲鳴の途中で捨てて戻せなくならないようにするため。
// 大きい音量で鳴っていた時間の方が長いとき (大きい音源が短い間だけ元の音量に戻ることを繰り返すときなど) は、
// 大きい音量をタブの音量として扱い、戻すたびに補正を上げ下げし続けないよう捨てる。そのとき戻し終えていて
// (awaitingRevert が false)、2 つの遅い平均がどちらも覚えた値 + config.catchUpEnterDb 以下なら (戻した後に
// まだ上がっていなければ)、discardedAsLouder を true にする。呼び出し側は、捨ててから config.levelsBeforeRiseMemorySec 以内に大きくなる向きの追従モードに入る
// 1 回を元の音量への戻りとして扱い、戻したばかりの遅い平均 (元の音量) を新しい値として覚え直さない (louderReturnSec)。
// 期限を設けるのは、1 回だけの長めの大きな区間を戻した後に元の音量が続いたときに、ずっと後の無関係な悲鳴まで
// 戻りとして扱わないため。
const ageLevelsBeforeRise = (
  state: TabLoudnessState,
  silenceDtSec: number,
  config: MixerConfig,
): AgedLevelsBeforeRise => {
  const before = state.levelsBeforeRise;
  if (before === null) return { levelsBeforeRise: null, discardedAsLouder: false };
  const { loud, raised } = assessRaiseAboveLevelsBeforeRise(state, before, config);
  const elapsedSec = before.elapsedSec + silenceDtSec;
  const raisedSec = before.raisedSec + (loud ? silenceDtSec : 0);
  const louderLonger = raisedSec > elapsedSec / 2;
  if (elapsedSec > config.levelsBeforeRiseMemorySec && (!raised || louderLonger)) {
    const slowNearBefore =
      state.loudnessDb !== null
      && state.inputLoudnessDb !== null
      && state.loudnessDb <= before.loudnessDb + config.catchUpEnterDb
      && state.inputLoudnessDb <= before.inputLoudnessDb + config.catchUpEnterDb;
    return {
      levelsBeforeRise: null,
      discardedAsLouder: louderLonger && slowNearBefore && !before.awaitingRevert,
    };
  }
  return { levelsBeforeRise: { ...before, elapsedSec, raisedSec }, discardedAsLouder: false };
};

// 更新後の速い平均 fastDb が、覚えた値 beforeDb の近くまで下がったか。遅い平均 slowDb が覚えた値から
// 上がった分の半分 (config.catchUpEnterDb まで) を、覚えた値に足した値以下なら true。
// 上がった分の半分で判定するのは、0.5 秒ほどの短い大きな音で遅い平均が数 dB しか上がらなかったときも、
// 元の音量に戻れば戻せるようにしつつ、大きくなったまま揺らいでいる音量では戻さないため。
const hasReturnedToLevelBeforeRise = (
  fastDb: number,
  slowDb: number,
  beforeDb: number,
  config: MixerConfig,
): boolean => fastDb <= beforeDb + Math.min(config.catchUpEnterDb, Math.max(0, slowDb - beforeDb) / 2);

// stepTabLoudness の手順 4-b。悲鳴などの短い大きな音が終わって音量が戻ったかを判定し、戻っていれば、
// 2 つの遅い平均を覚えた値 (levelsBeforeRise) に戻し、追従モードと保留をやめた状態を返す。戻さなければ null。
// 次をすべて満たすときに戻す。
// - levelsBeforeRise を覚えていて、awaitingRevert が true (大きくなる向きの追従モードに入ってから、まだ戻して
//   いない) で、2 つの遅い平均が計測済み
// - 2 つの遅い平均のどちらかが、覚えた値より config.catchUpExitDb を超えて大きい
// - 入力の音量とバランス基準の音量のどちらも、hasReturnedToLevelBeforeRise (速い平均が覚えた値の近くまで下がった)
// 戻すときは、2 つの遅い平均をそれぞれ覚えた値との小さい方にし、awaitingRevert を false にする。覚えた値は捨てない。
// awaitingRevert で 1 回に限るのは、戻した後の普段の揺らぎで遅い平均が覚えた値を少し上回るたびに押し戻して、
// 遅い平均を低めに (自動補正を高めに) 偏らせないため。
const revertToLevelsBeforeRise = (
  state: TabLoudnessState,
  levels: CatchUpLevels,
  config: MixerConfig,
): TabLoudnessState | null => {
  const before = state.levelsBeforeRise;
  if (
    before === null
    || !before.awaitingRevert
    || state.loudnessDb === null
    || state.inputLoudnessDb === null
  ) {
    return null;
  }
  const raised =
    state.loudnessDb - before.loudnessDb > config.catchUpExitDb
    || state.inputLoudnessDb - before.inputLoudnessDb > config.catchUpExitDb;
  const returned =
    hasReturnedToLevelBeforeRise(levels.fastLoudnessDb, state.loudnessDb, before.loudnessDb, config)
    && hasReturnedToLevelBeforeRise(
      levels.fastInputLoudnessDb,
      state.inputLoudnessDb,
      before.inputLoudnessDb,
      config,
    );
  if (!raised || !returned) return null;
  return {
    ...state,
    loudnessDb: Math.min(state.loudnessDb, before.loudnessDb),
    inputLoudnessDb: Math.min(state.inputLoudnessDb, before.inputLoudnessDb),
    catchUpDirection: null,
    dropPendingSec: 0,
    levelsBeforeRise: { ...before, awaitingRevert: false },
  };
};

// stepTabLoudness の手順 4-d。この tick で大きくなる向きの追従モードに入った (state は追従モードが rising でなく、
// catchUpDirection が rising) ときに、state.nextRiseIsReturn が false で state.louderReturnSec が 0 なら、次の値を返す。
// - 覚えている値があり、awaitingRevert が true (まだ戻していない) なら、覚えている値をそのまま
// - 覚えている値があり、awaitingRevert が false (戻し終えた後) なら、経過秒と raisedSec は保ったまま、state の
//   2 つの遅い平均と autoBalanceGainDb で覚え直し、awaitingRevert を true にした値。戻した後に音量や補正が
//   動いていても、次の大きな音の後はその直前の値に戻すため。まだ戻していない間に書き換えないのは、大きな音で
//   上がったままの遅い平均を覚えないため
// - 覚えている値が無ければ、state の 2 つの遅い平均と autoBalanceGainDb を経過秒 0 として覚えた値
// それ以外は state.levelsBeforeRise をそのまま返す。
const rememberLevelsBeforeRise = (
  state: TabLoudnessState,
  catchUpDirection: CatchUpDirection | null,
  autoBalanceGainDb: number,
): LevelsBeforeRise | null => {
  const enteredRising = catchUpDirection === 'rising' && state.catchUpDirection !== 'rising';
  if (
    !enteredRising
    || state.nextRiseIsReturn
    || state.louderReturnSec > 0
    || state.loudnessDb === null
    || state.inputLoudnessDb === null
  ) {
    return state.levelsBeforeRise;
  }
  if (state.levelsBeforeRise !== null) {
    if (state.levelsBeforeRise.awaitingRevert) return state.levelsBeforeRise;
    return {
      ...state.levelsBeforeRise,
      loudnessDb: state.loudnessDb,
      inputLoudnessDb: state.inputLoudnessDb,
      autoBalanceGainDb,
      awaitingRevert: true,
    };
  }
  return {
    loudnessDb: state.loudnessDb,
    inputLoudnessDb: state.inputLoudnessDb,
    autoBalanceGainDb,
    elapsedSec: 0,
    raisedSec: 0,
    awaitingRevert: true,
  };
};

// stepTabLoudness の手順 4-d。nextRiseIsReturn・sinceRiseSec・louderReturnSec を更新した値を返す。sinceRiseSec には、
// この tick の silenceDtSec を足した後の秒数を渡す。上から順に判定する。
// 1. この tick で大きくなる向きの追従モードに入ったら、nextRiseIsReturn を false、sinceRiseSec と louderReturnSec を
//    0 にする
// 2. この tick で小さくなる向きの追従モードに入り、sinceRiseSec が config.catchUpDropHoldSec +
//    config.levelsBeforeRiseMemorySec (30 秒) を超えていれば、nextRiseIsReturn を true にする
// 3. それ以外は nextRiseIsReturn と louderReturnSec を据え置く
// 大きくなる向きの追従モードに入ってから 30 秒以内に小さくなる向きの追従モードに入ったときは、大きな音を
// 戻さずに保留した後で元の音量へ追っただけなので、音源が静かになったとはみなさない。ここで true にすると、
// 静かな音源で 20 秒を超える間隔の悲鳴が続くときに、どの悲鳴も戻さなくなるため。
const updateRiseReturnTracking = (
  state: TabLoudnessState,
  catchUpDirection: CatchUpDirection | null,
  sinceRiseSec: number,
  config: MixerConfig,
): Pick<TabLoudnessState, 'nextRiseIsReturn' | 'sinceRiseSec' | 'louderReturnSec'> => {
  if (catchUpDirection === 'rising' && state.catchUpDirection !== 'rising') {
    return { nextRiseIsReturn: false, sinceRiseSec: 0, louderReturnSec: 0 };
  }
  const enteredFalling = catchUpDirection === 'falling' && state.catchUpDirection !== 'falling';
  const quieted =
    enteredFalling && sinceRiseSec > config.catchUpDropHoldSec + config.levelsBeforeRiseMemorySec;
  return {
    nextRiseIsReturn: quieted || state.nextRiseIsReturn,
    sinceRiseSec,
    louderReturnSec: state.louderReturnSec,
  };
};

// stepTabLoudness の手順 4-e。遅い平均 slowDb を 1 ブロック分更新した値を返す。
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

// stepTabLoudness の手順 4-c。更新後の速い平均と更新前の遅い平均の差で、追従モードにするかを決める。
// 差は、バランス基準の音量の差 (fastLoudnessDb - loudnessDb) と入力の音量の差
// (fastInputLoudnessDb - inputLoudnessDb) のうち、絶対値の大きい方を使う。上から順に判定する。
// 1. 遅い平均のどちらかが未計測 (null) なら、追従モードにせず保留もしない
// 2. 追従モード中で、差の符号が追従の向きと同じ (rising なら正、falling なら負) かつ絶対値が
//    config.catchUpExitDb 以上なら、追従モードを続ける (保留はしない)。そうでなければ追従モードを終えて、
//    3 以降の判定に進む
// 3. 差の絶対値が config.catchUpEnterDb 以下なら、追従モードにせず保留もやめる
// 4. 差が正 (音量が大きくなる向き) なら、すぐに rising の追従モードにする
// 5. 差が負 (小さくなる向き) なら dropPendingSec に pendingDtSec を足す。config.catchUpDropHoldSec に
//    届かなければ保留を続ける。届いたときは、直近の音量と遅い平均の差 (recentInputLoudnessDb -
//    inputLoudnessDb と recentLoudnessDb - loudnessDb のうち絶対値の大きい方) が -config.catchUpEnterDb
//    未満なら falling の追従モードにし (dropPendingSec は 0 に戻す)、そうでなければ (直近の音量が
//    戻っていれば) 保留を続ける
// 開始 (catchUpEnterDb) と終了 (catchUpExitDb) で閾値を分け、差が開始の閾値を下回った時点で
// 追従モードを抜けて、残りの差を遅い時定数で詰めることにならないようにする。
// pendingDtSec は保留の秒数に足す実際の経過秒 (stepTabLoudness の silenceDtSec)。
const decideCatchUp = (
  state: TabLoudnessState,
  levels: CatchUpLevels,
  pendingDtSec: number,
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
  const dropPendingSec = state.dropPendingSec + pendingDtSec;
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
  // true なら上げる向きには進めない (下げる向きにはすぐ付いていく)。休止中のタブで音が戻った直後に使う
  // (shared/mixer-activity.ts の stepRiseHoldSec)。省略時は false
  riseHeld?: boolean;
  // stepTabLoudness が遅い平均を大きくなる前の値に戻した tick の、戻す先の自動補正
  // (TabLoudnessState.revertToGainDb)。戻していなければ null。省略時は null
  revertToGainDb?: number | null;
};

// タブ 1 つ分の自動補正を 1 tick 分進めた値 (dB) を返す。補正はそのタブの音量と目標の音量だけで決まり、
// 他のタブの音量・一時停止・タブの増減には影響されない。上から順に判定する。
// 1. sounding が false、または loudnessDb が null なら、正の補正だけを 0 に戻し (Math.min(gainDb, 0))、
//    負の補正は据え置く。一時停止の後に大きい音で再開したときに、据え置いた正の補正で大きすぎる音を
//    出さないため
// 2. 目標の補正 = clamp(targetLevelDb - loudnessDb, config.minAutoGainDb, config.maxAutoGainDb)
// 3. 目標の補正が gainDb 以下なら、目標の補正をそのまま返す (下げる向きはすぐに付いていく)
// 4. riseHeld が true なら、gainDb をそのまま返す (上げる向きには進めない。revertToGainDb があっても上げない)
// 5. 戻す先の補正 = revertToGainDb が null なら gainDb、そうでなければ max(gainDb, min(目標の補正, revertToGainDb))
//    (大きな音が終わって遅い平均を大きくなる前の値に戻した tick では、大きくなる前の補正まですぐに上げる。
//    目標の補正は追い越さない)
// 6. 戻す先の補正と、gainDb + config.autoGainRiseDbPerSec × dtSec と目標の補正のうち小さい方の、
//    大きい方を返す (上げる向きは 1 秒あたり autoGainRiseDbPerSec までに抑え、目標の補正は追い越さない)
// 状態を初期化した直後も、呼び出し側が gainDb を 0 にして渡すので、目標の補正が正なら 0 dB から
// 上限の速さで上がっていく。
export const stepAutoBalanceGain = (
  input: AutoBalanceGainInput,
  config: MixerConfig = MIXER_CONFIG,
): number => {
  const {
    gainDb,
    loudnessDb,
    sounding,
    targetLevelDb,
    dtSec,
    riseHeld = false,
    revertToGainDb = null,
  } = input;
  if (!sounding || loudnessDb === null) return Math.min(gainDb, 0);
  const targetGainDb = clampDb(
    targetLevelDb - loudnessDb,
    config.minAutoGainDb,
    config.maxAutoGainDb,
  );
  if (targetGainDb <= gainDb) return targetGainDb;
  if (riseHeld) return gainDb;
  const revertedGainDb =
    revertToGainDb === null ? gainDb : Math.max(gainDb, Math.min(targetGainDb, revertToGainDb));
  return Math.max(
    revertedGainDb,
    Math.min(targetGainDb, gainDb + config.autoGainRiseDbPerSec * dtSec),
  );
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
