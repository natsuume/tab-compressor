import { useState } from 'react';

export type DraftValue<T> = {
  // 画面に表示する値。入力した値が保存済みの値に反映されるまでは、入力した値
  value: T;
  // 入力した値を手元に持つ。保存済みの値がこの値に追いついたら、手元の値を捨てる
  setDraft: (next: T) => void;
};

// storage への保存と変更の通知を待ってから画面に反映される設定値を、入力した直後から表示するための hook。
// 保存済みの値 storedValue が変わったときに、手元の値と同じなら手元の値を捨てる。続けて入力したときに
// 古い値の通知が先に届いても、手元の値と違う間は手元の値を表示し続けるので、入力した値が巻き戻らない。
// 保存に失敗したときや、別の画面が別の値を保存したときは、次に入力するまで手元の値を表示し続ける。
export const useDraftValue = <T>(storedValue: T): DraftValue<T> => {
  const [draft, setDraft] = useState<{ value: T } | null>(null);
  const [lastStoredValue, setLastStoredValue] = useState(storedValue);
  // 保存済みの値が変わったときに、描画中に手元の値を捨てる (React の「props の変化に応じて state を
  // 調整する」書き方。effect で捨てると、古い値で 1 回描画してしまう)。
  if (!Object.is(storedValue, lastStoredValue)) {
    setLastStoredValue(storedValue);
    if (draft !== null && Object.is(storedValue, draft.value)) setDraft(null);
  }
  return {
    value: draft === null ? storedValue : draft.value,
    setDraft: (next) => setDraft({ value: next }),
  };
};
