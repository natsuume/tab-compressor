import { updateExponentialAverage } from './auto-makeup';
import { clampDb, dbToLinear, meanSquareToDb } from './level-math';
import { ratioPercentToWeight } from './tab-mixer';

// ミキサー: タブごとのコンプレッサーを通した後の音量を、全タブ共通の目標の音量 (ミキサー設定の targetLevelDb) に寄せる。
// 自動補正はそのタブの音量と目標の音量だけで決め、他のタブの音量・一時停止・タブの増減には依らない。
// 他のタブの音量から基準を決めると (以前の版は音が出ているタブの中央値)、1 つのタブが大きくなったり
// 一時停止したりしただけで、音量が変わっていないタブの補正まで上がるため。
// 自動補正は、下げる向きは 1 秒あたり autoGainFallDbPerSec、上げる向きは autoGainRiseDbPerSec までの速さで動かす
// (stepAutoBalanceGain)。悲鳴などの急に大きくなった音はタブごとのコンプレッサーが抑えるので、ミキサーは
// 音量の変化が耳につかない速さで揃える。鳴り始めだけは、すぐに目標に合わせる。
// 音が出ていないタブは正の補正だけを 0 dB に戻す。
// 各タブのミキサーゲイン = 自動補正 (自動追従 ON のとき) + 比率による配分。
// 自動追従 OFF のときは比率による配分だけが掛かる。
// 揃える音量 (バランス基準の音量) には手動 Makeup を含めない。手動 Makeup は自動 Makeup と同じく
// 基準に加算するオフセットなので、自動追従 ON でも「他のタブよりその dB だけ大きい・小さい」が残る。

// タブの音量は 2 つの速さの指数移動平均で測る。自動補正に使うのは遅い平均で、普段は長い時定数で
// 平均してコンテンツの細かな抑揚にゲインが揺れないようにする。速い平均と遅い平均の差が開いたときは
// 音量そのものが変わった (動画の切り替え・広告・場面転換など) とみなし、遅い平均も速い時定数で
// 追従させる (追従モード)。
// 差は、バランス基準の音量 (compressor 出力側) と、compressor 手前の入力の音量の両方で測る。
// compressor は音量の変化を縮めるため、バランス基準の音量だけでは、入力が 10 dB 変わっても差が
// 開始の閾値に届かないことがある。
// 音量が小さくなる方向の追従モードは、差が開いた状態が catchUpDropHoldSec (10 秒) 続いてから始める。
// それまでは遅い平均を更新しない (保留)。静かな区間でゲインを持ち上げると、元の音量に戻った
// 直後に大きすぎる音が出るため。雑談配信では、話し声が途切れて BGM だけが鳴る区間が数秒〜10 秒ほど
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
// 大きくなる向きの追従モードに入ったときは、その直前の 2 つの遅い平均を覚える (levelsBeforeRise)。
// 悲鳴などの短い大きな音が終わり、音量が覚えた値の近くまで戻ったら、遅い平均を覚えた値に戻す。
// 戻さないと、大きな音に合わせて上げた遅い平均が小さくなる向きの保留 (10 秒) で据え置かれ、大きな音の後も
// 自動補正が下がり続けるため。自動補正は、戻した平均に向けて上げる向きの速さの上限で上げる。
// 覚えた値は、覚えてから levelsBeforeRiseMemorySec (10 秒) で捨てる。それまでは新しく覚えず、戻し終えた後に
// 再び大きくなったときは、10 秒の数え方は続けたまま、その直前の値で覚え直す。
// 大きい音源が短い間隔で元の音量に戻ることを繰り返す場合に、戻すたびに補正を上げ下げし続けないため。
// ただし 10 秒を過ぎた時点で大きな音の途中なら、覚えた音量の近くで鳴っていた時間の方が長い間は残す。
// 悲鳴が 10 秒前後の間隔で続くときに、2 回目の悲鳴の途中で捨てて戻せなくならないようにするため。
// 小さくなる向きの追従モードに入った後は、次に大きくなる向きの追従モードに入る 1 回を元の音量への戻りとして
// 扱い、その直前の値を覚えない (nextRiseIsReturn)。BGM だけが鳴る区間が 10 秒を超えた後に短い発言が続くと、
// 発言は悲鳴と同じ「短い大きな音」に見える。覚えると発言のたびに BGM の音量に合わせた補正へ戻し、次の発言の
// 出だしが大きく鳴り続けるため。その代わり、静かな音源に変わった後の最初の悲鳴は戻さない。

// ミキサーの制御パラメータ。
export type MixerConfig = {
  // 遅い平均 (自動補正に使うタブの音量) の時定数 (秒)
  loudnessTimeConstantSec: number;
  // 速い平均の時定数 (秒)
  fastLoudnessTimeConstantSec: number;
  // 追従モード中に、遅い平均を速い平均に向けて更新するときの時定数 (秒)
  catchUpTimeConstantSec: number;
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
  // 大きな音の後に音量が覚えた値の近くまで下がった状態が、この秒数続いたら覚えた値に戻す。
  // 発話の語間や息継ぎのごく短い落ち込みで誤って戻し、語頭ごとに音量が跳ねるのを防ぐ
  revertHoldSec: number;
  // 一度覚えた値に戻してから、次に大きくなる向きの追従モードに入ったときに再び覚え直すまでの最小間隔 (秒)。
  // これより短い間隔で再び大きくなったときは、単発の悲鳴ではなく大きい音が短い合間を挟んで続く音源とみなし、
  // 覚えた値を捨てて補正の上下動 (ポンピング) を止める
  minRevertIntervalSec: number;
  // 入力の RMS (dBFS) がこれ未満のブロックは無音として扱い、音量の平均を更新しない
  gateDb: number;
  // 最後に音が出てからこの秒数までは「音が出ているタブ」として自動補正を更新する
  soundingHoldSec: number;
  // 自動補正の下限 (dB)
  minAutoGainDb: number;
  // 自動補正の上限 (dB)
  maxAutoGainDb: number;
  // 自動補正を上げる向きの速さの上限 (dB/秒)
  autoGainRiseDbPerSec: number;
  // 自動補正を下げる向きの速さの上限 (dB/秒)。大きな音の出だしはタブごとのコンプレッサーが抑えるので、
  // ミキサーは音量の変化が耳につかない速さで下げる
  autoGainFallDbPerSec: number;
  // ほかのタブが鳴り始めたり比率を上げたりしたときに、このタブの配分を下げる速さの上限 (dB/秒)
  allocationFallDbPerSec: number;
  // 音量を計測し始めてから、下げる向きの速さの上限を掛けずに目標に合わせる秒数
  initialAlignSec: number;
  // 状態を初期化してからこの秒数までのブロックは平均に使わない。タブを ON にした直後は
  // compressor の内部遅延とエネルギー計測窓がまだ新しい音で埋まっておらず、
  // 実際より低い値を平均の初期値にしてしまうため
  warmupSec: number;
};

export const MIXER_CONFIG: MixerConfig = {
  loudnessTimeConstantSec: 5,
  fastLoudnessTimeConstantSec: 0.3,
  catchUpTimeConstantSec: 0.18,
  catchUpEnterDb: 5,
  catchUpExitDb: 0.3,
  catchUpDropHoldSec: 10,
  recentLoudnessTimeConstantSec: 0.1,
  levelsBeforeRiseMemorySec: 10,
  revertHoldSec: 0.25,
  minRevertIntervalSec: 2.5,
  gateDb: -50,
  soundingHoldSec: 3,
  minAutoGainDb: -24,
  maxAutoGainDb: 6,
  autoGainRiseDbPerSec: 1,
  autoGainFallDbPerSec: 3,
  allocationFallDbPerSec: 2,
  initialAlignSec: 0.5,
  warmupSec: 0.06,
};

// 追従モードの向き。rising は音量が大きくなる向き、falling は小さくなる向き。
export type CatchUpDirection = 'rising' | 'falling';

// 大きくなる向きの追従モードに入る直前の値 (TabLoudnessState.levelsBeforeRise)。
export type LevelsBeforeRise = {
  // バランス基準の音量 (dB) の遅い平均
  loudnessDb: number;
  // 入力の音量 (dB) の遅い平均
  inputLoudnessDb: number;
  // 覚えてからの経過秒
  elapsedSec: number;
  // 覚えてから、音量が覚えた値より大きかった秒数 (isRaisedAboveLevelsBeforeRise)
  raisedSec: number;
  // 音量が覚えた値の近くまで下がった状態が連続している秒数 (revertHoldSec の判定に使う)
  returnHoldSec: number;
  // 直近に戻し終えてからの経過秒 (awaitingRevert が false の間に増え、minRevertIntervalSec の判定に使う)
  sinceRevertSec: number;
  // 大きくなる向きの追従モードに入ってから、まだ戻していないか。戻したら false にし、次に大きくなる向きの
  // 追従モードに入ったら true に戻す
  awaitingRevert: boolean;
};

// タブ 1 つ分の音量の計測状態。
export type TabLoudnessState = {
  // バランス基準の音量 (dB、自動 Makeup を足す前) の遅い平均。自動補正に使う。未計測なら null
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
};

export type TabLoudnessMeasurement = {
  // 今回のブロックの入力 RMS (dBFS)。ゲート判定と追従モードの判定に使う
  inputDb: number;
  // 今回のブロックのバランス基準の音量 (dBFS、自動 Makeup を足す前)。compressor 出力が 0 で計測できなければ null
  balanceLevelDb: number | null;
  // 前回の計測からの経過秒。平均の更新に使う (呼び出し側が上限を設けている)
  dtSec: number;
  // 無音の経過秒 (silentSec) と、小さくなる向きの保留の秒数 (dropPendingSec) に足す秒数。省略時は dtSec。
  // 呼び出し側は dtSec より大きい上限で抑えた実際の経過秒を渡す。タイマーが間引かれて tick の間隔が
  // 空いたときも、無音や保留が続いた時間を実際の時間に近い値で数えるため
  silenceDtSec?: number;
};

// 計測値 1 ブロック分でタブの音量の状態を更新し、新しい状態オブジェクトを返す (引数は変更しない)。
// どの場合も elapsedSec に dtSec、sinceRiseSec に silenceDtSec を足し、
// ageLevelsBeforeRise で覚えた値 (levelsBeforeRise) の経過秒を進める。louderReturnSec は、discardedAsLouder なら
// config.levelsBeforeRiseMemorySec にし、そうでなければ silenceDtSec だけ減らす (0 未満にはしない)。
// そのうえで上から順に判定する。
// 1. 足した後の elapsedSec が config.warmupSec 未満なら、それ以外のフィールドは据え置く
// 2. inputDb が config.gateDb 未満なら、silentSec に silenceDtSec (省略時は dtSec) を足す。足した後の silentSec が
//    config.soundingHoldSec を超えたら catchUpDirection を null、dropPendingSec を 0 に戻し、
//    fastLoudnessDb と recentLoudnessDb を loudnessDb、fastInputLoudnessDb と recentInputLoudnessDb を
//    inputLoudnessDb の値にする。それ以外のフィールドは据え置く
// 3. balanceLevelDb が null なら、それ以外のフィールドは据え置く
// 4. それ以外は次の順に更新し、silentSec を 0 に戻す
//    a. 2 つの速い平均を config.fastLoudnessTimeConstantSec で、2 つの直近の音量を
//       config.recentLoudnessTimeConstantSec で更新する。fastLoudnessDb と recentLoudnessDb は
//       balanceLevelDb、fastInputLoudnessDb と recentInputLoudnessDb は inputDb の平均
//    b. revertToLevelsBeforeRise で、大きな音が終わって音量が戻ったかを判定する。戻っていれば、2 つの
//       遅い平均を覚えた値に戻し、追従モードと保留をやめた状態を以降の判定に使う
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
  const { inputDb, balanceLevelDb, dtSec, silenceDtSec = dtSec } = measurement;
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
            : { ...levelsBeforeRise, returnHoldSec: 0 },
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
  const base = stepRevertToLevelsBeforeRise(
    current,
    levels,
    { inputDb, balanceLevelDb },
    silenceDtSec,
    config,
  );
  const { catchUpDirection, dropPendingSec } = decideCatchUp(base, levels, silenceDtSec, config);
  const remembered = rememberLevelsBeforeRise(base, catchUpDirection, config);
  const next = {
    ...levels,
    catchUpDirection,
    dropPendingSec,
    silentSec: 0,
    elapsedSec,
    levelsBeforeRise: remembered.levelsBeforeRise,
    ...updateRiseReturnTracking(
      base,
      catchUpDirection,
      carried.sinceRiseSec,
      remembered.discardedAsRapidRepeat,
      config,
    ),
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

// state の速い平均と遅い平均のどれかが、覚えた値 + config.catchUpEnterDb より大きいか (大きな音の途中か、
// 大きな音の後に遅い平均を戻す前か)。
const isRaisedAboveLevelsBeforeRise = (
  state: TabLoudnessState,
  before: LevelsBeforeRise,
  config: MixerConfig,
): boolean => {
  const exceeds = (valueDb: number | null, beforeDb: number): boolean =>
    valueDb !== null && valueDb > beforeDb + config.catchUpEnterDb;
  return (
    exceeds(state.fastLoudnessDb, before.loudnessDb)
    || exceeds(state.loudnessDb, before.loudnessDb)
    || exceeds(state.fastInputLoudnessDb, before.inputLoudnessDb)
    || exceeds(state.inputLoudnessDb, before.inputLoudnessDb)
  );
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
// 更新前の state が isRaisedAboveLevelsBeforeRise なら、raisedSec にも silenceDtSec を足す。
// 足した後の経過秒が config.levelsBeforeRiseMemorySec を超えたら、次の両方を満たす間だけ残し、それ以外は
// 捨てて null を返す。
// - 更新前の state が isRaisedAboveLevelsBeforeRise (大きな音の途中か、戻す前)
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
  const raised = isRaisedAboveLevelsBeforeRise(state, before, config);
  const elapsedSec = before.elapsedSec + silenceDtSec;
  const raisedSec = before.raisedSec + (raised ? silenceDtSec : 0);
  const sinceRevertSec = before.awaitingRevert ? 0 : before.sinceRevertSec + silenceDtSec;
  const louderLonger = raisedSec > elapsedSec / 2;
  // 既に音量が戻って revertHoldSec の確認中 (returnHoldSec > 0) の間は、確認が終わるまで捨てない。
  if (
    elapsedSec > config.levelsBeforeRiseMemorySec
    && before.returnHoldSec === 0
    && (!raised || louderLonger)
  ) {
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
  return {
    levelsBeforeRise: { ...before, elapsedSec, raisedSec, sinceRevertSec },
    discardedAsLouder: false,
  };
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

// stepTabLoudness の手順 4-b。悲鳴などの短い大きな音が終わって音量が戻ったかを判定する。
// 速い平均と今回のブロックの両方が覚えた値の近くまで下がった状態が config.revertHoldSec 連続したら、
// 2 つの遅い平均を覚えた値 (levelsBeforeRise) に戻し、追従モードと保留をやめた状態を返す。
// 発話の語間や息継ぎ (BGM などが鳴っていてゲートを下回らない短い谷) で誤って戻さないよう確認時間を設ける。
const stepRevertToLevelsBeforeRise = (
  state: TabLoudnessState,
  levels: CatchUpLevels,
  sample: { inputDb: number; balanceLevelDb: number },
  holdDtSec: number,
  config: MixerConfig,
): TabLoudnessState => {
  const before = state.levelsBeforeRise;
  if (
    before === null
    || !before.awaitingRevert
    || state.loudnessDb === null
    || state.inputLoudnessDb === null
  ) {
    return state;
  }
  const raised =
    state.loudnessDb - before.loudnessDb > config.catchUpExitDb
    || state.inputLoudnessDb - before.inputLoudnessDb > config.catchUpExitDb;
  const fastReturned =
    hasReturnedToLevelBeforeRise(levels.fastLoudnessDb, state.loudnessDb, before.loudnessDb, config)
    && hasReturnedToLevelBeforeRise(
      levels.fastInputLoudnessDb,
      state.inputLoudnessDb,
      before.inputLoudnessDb,
      config,
    );
  const sampleNearBefore =
    sample.balanceLevelDb <= before.loudnessDb + config.catchUpEnterDb
    && sample.inputDb <= before.inputLoudnessDb + config.catchUpEnterDb;

  if (!raised || !fastReturned || !sampleNearBefore) {
    if (before.returnHoldSec === 0) return state;
    return {
      ...state,
      levelsBeforeRise: { ...before, returnHoldSec: 0 },
    };
  }

  const returnHoldSec = before.returnHoldSec + holdDtSec;
  if (returnHoldSec + 1e-9 < config.revertHoldSec) {
    return {
      ...state,
      levelsBeforeRise: { ...before, returnHoldSec },
    };
  }

  return {
    ...state,
    loudnessDb: Math.min(state.loudnessDb, before.loudnessDb),
    inputLoudnessDb: Math.min(state.inputLoudnessDb, before.inputLoudnessDb),
    catchUpDirection: null,
    dropPendingSec: 0,
    levelsBeforeRise: {
      ...before,
      returnHoldSec: 0,
      sinceRevertSec: 0,
      awaitingRevert: false,
    },
  };
};

type RememberLevelsResult = {
  levelsBeforeRise: LevelsBeforeRise | null;
  discardedAsRapidRepeat: boolean;
};

// stepTabLoudness の手順 4-d。この tick で大きくなる向きの追従モードに入ったときに覚える値を更新する。
// - 戻し終えた後 (awaitingRevert が false) に sinceRevertSec < config.minRevertIntervalSec の短い間隔で
//   再び大きくなったときは、単発の悲鳴ではなく短い合間を挟んで大きい音が続く音源 (連続した発話・歌など)
//   とみなし、覚えた値を捨てて discardedAsRapidRepeat を true にする (補正の急激な上下動を防ぐ)。
// - minRevertIntervalSec 以上経ってから再び大きくなったときは、経過秒と raisedSec を保ったまま覚え直す。
const rememberLevelsBeforeRise = (
  state: TabLoudnessState,
  catchUpDirection: CatchUpDirection | null,
  config: MixerConfig,
): RememberLevelsResult => {
  const enteredRising = catchUpDirection === 'rising' && state.catchUpDirection !== 'rising';
  if (
    !enteredRising
    || state.nextRiseIsReturn
    || state.louderReturnSec > 0
    || state.loudnessDb === null
    || state.inputLoudnessDb === null
  ) {
    return { levelsBeforeRise: state.levelsBeforeRise, discardedAsRapidRepeat: false };
  }
  if (state.levelsBeforeRise !== null) {
    if (state.levelsBeforeRise.awaitingRevert) {
      return { levelsBeforeRise: state.levelsBeforeRise, discardedAsRapidRepeat: false };
    }
    if (state.levelsBeforeRise.sinceRevertSec < config.minRevertIntervalSec) {
      return { levelsBeforeRise: null, discardedAsRapidRepeat: true };
    }
    return {
      levelsBeforeRise: {
        ...state.levelsBeforeRise,
        loudnessDb: state.loudnessDb,
        inputLoudnessDb: state.inputLoudnessDb,
        returnHoldSec: 0,
        sinceRevertSec: 0,
        awaitingRevert: true,
      },
      discardedAsRapidRepeat: false,
    };
  }
  return {
    levelsBeforeRise: {
      loudnessDb: state.loudnessDb,
      inputLoudnessDb: state.inputLoudnessDb,
      elapsedSec: 0,
      raisedSec: 0,
      returnHoldSec: 0,
      sinceRevertSec: 0,
      awaitingRevert: true,
    },
    discardedAsRapidRepeat: false,
  };
};

// stepTabLoudness の手順 4-d。nextRiseIsReturn・sinceRiseSec・louderReturnSec を更新した値を返す。
const updateRiseReturnTracking = (
  state: TabLoudnessState,
  catchUpDirection: CatchUpDirection | null,
  sinceRiseSec: number,
  discardedAsRapidRepeat: boolean,
  config: MixerConfig,
): Pick<TabLoudnessState, 'nextRiseIsReturn' | 'sinceRiseSec' | 'louderReturnSec'> => {
  if (catchUpDirection === 'rising' && state.catchUpDirection !== 'rising') {
    return {
      nextRiseIsReturn: false,
      sinceRiseSec: 0,
      louderReturnSec: discardedAsRapidRepeat ? config.levelsBeforeRiseMemorySec : 0,
    };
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
//   falling なら小さい) ときは、fastDb に向けて config.catchUpTimeConstantSec で更新する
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
    return updateExponentialAverage(slowDb, fastDb, dtSec, config.catchUpTimeConstantSec);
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

// 自動補正を下げるときに、どの音量に合う値まで下げてよいかを返す。null なら下げない。
// 大きな音が終わっても、遅い平均は元の音量に戻すと判定するまで (音が止まれば、再び鳴るまで) 大きいまま残る。
// その間に、終わった音に合わせて下げ続けないために使う。
// - いまのブロックが無音 (入力がゲート未満) か、未計測なら null
// - 直近の音量が遅い平均より config.catchUpEnterDb を超えて小さければ、小さくなる向きの保留が
//   config.revertHoldSec 続くまでは null (直近の音量が、まだ大きな音から下がっている途中のため)。その後は
//   直近の音量。大きな音の後に元より大きい音量で落ち着いたときや、保留中に目標の音量を下げたときに下げるため
// - それ以外は遅い平均
export const loudnessForGainFallDb = (
  state: TabLoudnessState,
  config: MixerConfig = MIXER_CONFIG,
): number | null => {
  const { loudnessDb, recentLoudnessDb, silentSec, dropPendingSec } = state;
  if (loudnessDb === null || silentSec > 0) return null;
  const dropped =
    recentLoudnessDb !== null && recentLoudnessDb < loudnessDb - config.catchUpEnterDb;
  if (!dropped) return loudnessDb;
  return dropPendingSec < config.revertHoldSec ? null : recentLoudnessDb;
};

// 圧縮前と圧縮後の音量 (dB) の平均
export type LoudnessLevels = Pick<LevelsBeforeRise, 'loudnessDb' | 'inputLoudnessDb'>;

// 大きな音に自動補正が追いついたとみなす、必要な補正との差 (dB)
const GAIN_REACHED_TOLERANCE_DB = 1;
// 大きくなる前の音量に自動補正がまだ合っているとみなす、必要な補正との差 (dB)。圧縮が強いと、大きな音と元の音の
// 圧縮後の差が小さく、両方に合っているように見えることがある。そのときは元の音量への戻りを優先する
const GAIN_NEAR_BEFORE_RISE_DB = 6;

// levelsMatchingGain に渡す、遅い平均と大きくなる前の音量のそれぞれの目標 (dB)
export type LevelTargets = {
  averageDb: number;
  beforeRiseDb: number;
};

// 自動補正 autoBalanceGainDb が、いまどの音量に合わせた値かを返す。未計測なら null。
// 自動補正は速さの上限までしか動かないので、大きな音の途中では、まだ大きくなる前の音量に合わせた値のことがある。
// 大きくなる前の音量 (levelsBeforeRise) を覚えていて、必要な補正にまだ届いていないか、大きくなる前の音量にも
// 合っていれば覚えた音量を、それ以外は遅い平均を返す。設定の変更による音量の変化を、補正が合っている音量で見積もるために使う。
// targets は、平均した音量 (自動 Makeup と音圧との差を足す前) で表した目標の音量。音圧との差は音によって違うので、
// 遅い平均と大きくなる前の音量で、それぞれの値を渡す。
export const levelsMatchingGain = (
  state: TabLoudnessState,
  autoBalanceGainDb: number,
  targets: LevelTargets,
  config: MixerConfig = MIXER_CONFIG,
): LoudnessLevels | null => {
  const { inputLoudnessDb, loudnessDb, levelsBeforeRise } = state;
  if (inputLoudnessDb === null || loudnessDb === null) return null;
  const average = { inputLoudnessDb, loudnessDb };
  if (levelsBeforeRise?.awaitingRevert !== true) return average;
  // 自動補正は範囲の端までしか動かないので、必要な補正も範囲に収めてから比べる
  const distanceDb = (levels: LoudnessLevels, targetDb: number): number =>
    Math.abs(
      clampDb(targetDb - levels.loudnessDb, config.minAutoGainDb, config.maxAutoGainDb)
      - autoBalanceGainDb,
    );
  const settledOnAverage =
    distanceDb(average, targets.averageDb) < GAIN_REACHED_TOLERANCE_DB
    && distanceDb(levelsBeforeRise, targets.beforeRiseDb) > GAIN_NEAR_BEFORE_RISE_DB;
  return settledOnAverage ? average : levelsBeforeRise;
};

export type AutoBalanceGainInput = {
  // 前回の tick までの自動補正 (dB)
  gainDb: number;
  // タブの音量 (stepTabLoudness の遅い平均 + 自動 Makeup)。未計測なら null
  loudnessDb: number | null;
  // 音が出ているタブか (isTabSounding の結果)
  sounding: boolean;
  // 目標の音量 (dBFS)。ミキサー設定の targetLevelDb
  targetLevelDb: number;
  // 前回の tick からの経過秒
  dtSec: number;
  // true なら上げる向きには進めない (下げる向きには進める)。休止中のタブで音が戻った直後に使う
  // (shared/mixer-activity.ts の stepRiseHoldSec)。省略時は false
  riseHeld?: boolean;
  // true なら、下げる向きの速さの上限を掛けない。鳴り始めの音量合わせに使う。省略時は false
  aligning?: boolean;
  // 下げる向きに進めるとき、この音量 (dB、自動 Makeup を足した後) に合う補正より下には下げない
  // (loudnessForGainFallDb)。null なら下げない。省略時は loudnessDb
  fallLoudnessDb?: number | null;
};

// タブ 1 つ分の自動補正を 1 tick 分進めた値 (dB) を返す。補正はそのタブの音量と目標の音量だけで決まり、
// 他のタブの音量・一時停止・タブの増減には影響されない。上から順に判定する。
// 1. sounding が false、または loudnessDb が null なら、正の補正だけを 0 に戻し (Math.min(gainDb, 0))、
//    負の補正は据え置く。一時停止の後に大きい音で再開したときに、据え置いた正の補正で大きすぎる音を
//    出さないため
// 2. 目標の補正 = clamp(targetLevelDb - loudnessDb, config.minAutoGainDb, config.maxAutoGainDb)
// 3. 目標の補正が gainDb 以下なら、gainDb - config.autoGainFallDbPerSec × dtSec と目標の補正のうち大きい方を
//    返す (下げる向きは 1 秒あたり autoGainFallDbPerSec までに抑え、目標の補正は追い越さない)。
//    aligning が true なら目標の補正をそのまま返す。そうでなければ、fallLoudnessDb に合う補正より下には下げない。
//    fallLoudnessDb が null か、それに合う補正が gainDb 以上なら、gainDb をそのまま返す
// 4. riseHeld が true なら、gainDb をそのまま返す (上げる向きには進めない)
// 5. gainDb + config.autoGainRiseDbPerSec × dtSec と目標の補正のうち小さい方を返す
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
    aligning = false,
    fallLoudnessDb = loudnessDb,
  } = input;
  if (!sounding || loudnessDb === null) return Math.min(gainDb, 0);
  const gainForDb = (levelDb: number): number =>
    clampDb(targetLevelDb - levelDb, config.minAutoGainDb, config.maxAutoGainDb);
  const targetGainDb = gainForDb(loudnessDb);
  if (targetGainDb <= gainDb) {
    if (aligning) return targetGainDb;
    if (fallLoudnessDb === null) return gainDb;
    const fallTargetGainDb = Math.min(gainDb, gainForDb(fallLoudnessDb));
    return Math.max(fallTargetGainDb, gainDb - config.autoGainFallDbPerSec * dtSec);
  }
  if (riseHeld) return gainDb;
  return Math.min(targetGainDb, gainDb + config.autoGainRiseDbPerSec * dtSec);
};

// 静的補正後の compressor 出力の平均二乗を、音量の平均に入れる値 (dBFS) に変える。
// 0 以下なら計測できないものとして null を返す (DB_FLOOR に丸めた値を音量として平均に入れないため)。
// 自動 Makeup と手動 Makeup は含めない。自動 Makeup は値がわかっているので、音源の音量の変化と区別できるよう
// 平均には入れず、目標の補正を求めるときに足す。手動 Makeup は基準に加算するオフセットとして残す
// (ファイル冒頭のコメントを参照)。
export const measureBalanceLevelDb = (compressedMeanSquare: number): number | null =>
  compressedMeanSquare <= 0 ? null : meanSquareToDb(compressedMeanSquare);

// コンプレッサーの設定の変更や自動 Makeup で、揃える音量が levelShiftDb だけ変わるときの自動補正を返す。
// 同じ大きさだけ反対向きに動かすので、変更の前後で出力の音量は変わらない。
// 音源の音量の変化と違って変化の大きさがわかっているため、速さの上限は掛けない。
// neededGainDb は、変わる前の音量を目標に揃えるのに必要な補正 (範囲を掛ける前の、目標の音量 - 揃える音量)。
// upperLimitDb は今の補正に掛かっている上限で、普段は config.maxAutoGainDb、音が出ていないタブでは 0 dB。
// 補正が上限で切られているときは、切られた値ではなく neededGainDb から動かす。切られた値から動かすと、
// 圧縮を強めてから元に戻したときなどに補正が下がりすぎて、上げ直す間小さく鳴るため。
// それ以外では、上がる向きと下がる向きで同じ大きさだけ動かす。自動 Makeup のように揺れ続ける値で片方だけを
// 弱めると、揺れるたびに補正が上がり、上げる向きの速さの上限を超えるため。
export const compensateLevelShift = (
  autoBalanceGainDb: number,
  levelShiftDb: number,
  neededGainDb: number,
  upperLimitDb = MIXER_CONFIG.maxAutoGainDb,
  config: MixerConfig = MIXER_CONFIG,
): number => {
  const cutAtUpperLimit = autoBalanceGainDb >= upperLimitDb && neededGainDb > upperLimitDb;
  const baseGainDb = cutAtUpperLimit ? neededGainDb : autoBalanceGainDb;
  return clampDb(baseGainDb - levelShiftDb, config.minAutoGainDb, upperLimitDb);
};

// 利用者がコンプレッサーの設定を変えて、揃える音量が levelShiftDb だけ変わるときの自動補正を返す。
// 引数は compensateLevelShift と同じ。違いは、変えた後に必要な補正より下げないことだけで、今の補正より上げもしない。
// 補正が必要な値へ上がる途中で圧縮を弱めると、同じ大きさだけ下げた値は必要な補正を下回り、上げ直す間小さく
// 鳴るため。自動 Makeup の揺れに使うと揺れるたびに補正が上がるので、利用者の操作による変化にだけ使う。
export const compensateSettingChange = (
  autoBalanceGainDb: number,
  levelShiftDb: number,
  neededGainDb: number,
  upperLimitDb = MIXER_CONFIG.maxAutoGainDb,
  config: MixerConfig = MIXER_CONFIG,
): number => {
  const neededAfterChangeDb = clampDb(
    neededGainDb - levelShiftDb,
    config.minAutoGainDb,
    upperLimitDb,
  );
  return Math.max(
    compensateLevelShift(autoBalanceGainDb, levelShiftDb, neededGainDb, upperLimitDb, config),
    Math.min(autoBalanceGainDb, neededAfterChangeDb),
  );
};

// 音が出ているかに応じた、自動補正の上限 (dB)。stepAutoBalanceGain は、音が出ていないタブの正の補正を 0 dB に戻す。
export const autoGainUpperLimitDb = (
  state: TabLoudnessState,
  config: MixerConfig = MIXER_CONFIG,
): number =>
  isTabSounding(state, config) ? config.maxAutoGainDb : 0;

// コンプレッサーのカーブを変えたときに、計測済みの音量を新しいカーブを通した場合の値へずらした状態を返す。
// levelShiftAt は、入力の音量 (dB) での圧縮後の音量の変化 (dB) を返す関数。
// ずらさないと、圧縮を強めて下がった音量を「音源が静かになった」とみなし、小さくなる向きの保留
// (catchUpDropHoldSec) の間、小さく鳴り続ける。未計測の値は null のままにする。
export const shiftLoudnessForCurveChange = (
  state: TabLoudnessState,
  levelShiftAt: (inputDb: number) => number,
): TabLoudnessState => {
  const shift = (loudnessDb: number | null, inputDb: number | null): number | null =>
    loudnessDb === null || inputDb === null ? loudnessDb : loudnessDb + levelShiftAt(inputDb);
  const shifted = {
    ...state,
    loudnessDb: shift(state.loudnessDb, state.inputLoudnessDb),
    fastLoudnessDb: shift(state.fastLoudnessDb, state.fastInputLoudnessDb),
    recentLoudnessDb: shift(state.recentLoudnessDb, state.recentInputLoudnessDb),
  };
  const { levelsBeforeRise } = state;
  if (levelsBeforeRise === null) return shifted;
  return {
    ...shifted,
    levelsBeforeRise: {
      ...levelsBeforeRise,
      loudnessDb: levelsBeforeRise.loudnessDb + levelShiftAt(levelsBeforeRise.inputLoudnessDb),
    },
  };
};

// 他タブの発音状態から求めた重み二乗和 (Σ_{j != self} w_j^2) を滑らかに追従する時定数 (秒)。
const OTHER_WEIGHT_RELEASE_TIME_CONSTANT_SEC = 0.6;

// 他タブの重み二乗和を 1 ステップ進める。
// - 他タブが鳴り始めたり比率が上がって二乗和が増える向き (target >= current) は即座に反映する。
//   配分を下げる速さは stepAllocationGainDb で抑える
// - 他タブが止まったり比率が下がって二乗和が減る向き (target < current) は時定数で滑らかに戻し、急な音量上昇を防ぐ
export const stepEffectiveOtherWeightSquare = (
  currentOtherSquare: number,
  targetOtherSquare: number,
  dtSec: number,
  releaseTimeConstantSec = OTHER_WEIGHT_RELEASE_TIME_CONSTANT_SEC,
): number => {
  const target = Math.max(0, targetOtherSquare);
  const current = Math.max(0, currentOtherSquare);
  if (target >= current) return target;
  if (dtSec <= 0 || releaseTimeConstantSec <= 0) return current;
  const next = current + (target - current) * (1 - Math.exp(-dtSec / releaseTimeConstantSec));
  return next < 1e-6 && target === 0 ? 0 : next;
};

// 中央 (50% → 重み w = 1.0) を基準にした他タブとの相対比率から、複数タブ配分の補正量 (dB、0 以下) を返す。
// 最終的な比率ゲイン g_self = w_self / sqrt(max(1, w_self^2 + S_other)) を、
//   soloFader = min(1, w_self)
//   multiTabFactor = max(1, w_self) / sqrt(max(1, w_self^2 + S_other))
// に分解したうちの multiTabFactor を dB で表す:
// - 単独タブ (S_other = 0) では w_self の値に関わらず 0 dB になり、50% 以下では soloFader = w_self で減衰、
//   50% 超では上限 (1.0) に収まる
// - 少なくとも 1 タブが既定の中央 (w >= 1) 以上で鳴っている複数タブ再生時は w_self^2 + S_other >= 1 となるため、
//   g_i = w_i / sqrt(Σ w_k^2) となり、他タブを下げなくても特定のタブを 50% より上げれば相対的に大きくなり、
//   かつ全タブの合計パワー Σ g_i^2 = 1.0 (目標の音量) が保たれる
export const computeMultiTabAllocationTargetDb = (
  selfWeight: number,
  otherSoundingWeightSquareSum: number,
): number => {
  const w = Math.max(0, selfWeight);
  const selfSq = w * w;
  const numeratorSq = Math.max(1, selfSq);
  const denominatorSq = Math.max(1, selfSq + Math.max(0, otherSoundingWeightSquareSum));
  if (numeratorSq >= denominatorSq) return 0;
  return 10 * Math.log10(numeratorSq / denominatorSq);
};

// 配分の補正 (dB、0 以下) を 1 tick 分進めた値を返す。
// - 下げる向き (ほかのタブが鳴り始めた、ほかのタブの比率が上がった) は、1 秒あたり
//   config.allocationFallDbPerSec までに抑える。下がりきるまでの間は、合計の音量が目標を超えることがある
// - 上げる向きは targetDb をそのまま返す。stepEffectiveOtherWeightSquare が滑らかに変えているため
export const stepAllocationGainDb = (
  currentDb: number,
  targetDb: number,
  dtSec: number,
  config: MixerConfig = MIXER_CONFIG,
): number =>
  Math.max(targetDb, currentDb - config.allocationFallDbPerSec * dtSec);

export type ChannelLinearGainInput = {
  ratioPercent: number;
  autoBalance: boolean;
  autoBalanceGainDb: number;
  allocationGainDb: number;
  // コンプレッサーの Makeup (手動 + 自動、dB)
  makeupGainDb: number;
};

// タブのチャンネルストリップに掛ける最終リニア倍率を返す。
// - 比率 0% は完全ミュート (0)
// - soloFader (min(1, w)) × multiTabFactor (dbToLinear(allocationGainDb)) = w / sqrt(max(1, w^2 + S_other)) により、
//   自動追従の ON / OFF に関わらず他タブとの比率配分が働く
// - 自動追従 ON のときはさらに単体の自動音量揃え (autoBalanceGainDb) を掛ける
// - コンプレッサーの Makeup (makeupGainDb) は、自動追従の ON / OFF に関わらず掛ける
export const computeChannelLinearGain = (input: ChannelLinearGainInput): number => {
  const weight = ratioPercentToWeight(input.ratioPercent);
  if (weight <= 0) return 0;
  const soloFader = Math.min(1, weight);
  const autoDb = input.autoBalance ? input.autoBalanceGainDb : 0;
  return soloFader * dbToLinear(input.makeupGainDb + autoDb + input.allocationGainDb);
};
