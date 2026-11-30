import { useState } from 'react';

export type DraftValue<T> = {
  // 画面に表示する値。入力した値が保存済みの値に反映されるまでは、入力した値
  value: T;
  // 入力した値を手元に持つ
  setDraft: (next: T) => void;
};

// storage への保存と変更の通知を待ってから画面に反映される設定値を、入力した直後から表示するための hook。
// storedValue は保存済みの値、isSaving は終わっていない保存があるか。
// 終わっていない保存が無く、保存済みの値が手元の値と同じになったときに、手元の値を捨てる。
// 値が同じかだけで捨てると、続けて入力したときに、前の入力の保存の通知 (たまたま今の入力と同じ値) で
// 手元の値を捨て、その後に届く間の入力の通知で表示が巻き戻るため。
// 保存に失敗したときや、別の画面が別の値を保存したときは、次に入力するまで手元の値を表示し続ける。
export const useDraftValue = <T>(storedValue: T, isSaving: boolean): DraftValue<T> => {
  const [draft, setDraft] = useState<{ value: T } | null>(null);
  // 描画中に手元の値を捨てる (React の「props の変化に応じて state を調整する」書き方。effect で捨てると、
  // 捨てる前の値で 1 回余分に描画する)。捨てた後の描画では draft が null なので、この分岐には入らない。
  if (draft !== null && !isSaving && Object.is(storedValue, draft.value)) {
    setDraft(null);
  }
  return {
    value: draft === null ? storedValue : draft.value,
    setDraft: (next) => setDraft({ value: next }),
  };
};
