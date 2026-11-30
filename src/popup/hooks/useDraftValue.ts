import { useState } from 'react';

export type DraftValue<T> = {
  // 画面に表示する値。入力した値の保存が画面の設定に届くまでは、入力した値
  value: T;
  // 入力した値を手元に持つ
  setDraft: (next: T) => void;
};

// storage への保存と変更の通知を待ってから画面に反映される設定値を、入力した直後から表示するための hook。
// storedValue は画面の設定の値、isSaveReflected は保存がすべて終わり、その値が画面の設定に届いているか。
// isSaveReflected が true になったら手元の値を捨て、storedValue を表示する。
// 値が同じかで捨てると、続けて入力したときに、前の入力の保存の通知 (たまたま今の入力と同じ値) で
// 手元の値を捨て、その後に届く間の入力の通知で表示が巻き戻るため。
// 保存に失敗したときも、保存が終わった時点で手元の値を捨てて、storage の値の表示に戻る。
export const useDraftValue = <T>(storedValue: T, isSaveReflected: boolean): DraftValue<T> => {
  const [draft, setDraft] = useState<{ value: T } | null>(null);
  // 描画中に手元の値を捨てる (React の「props の変化に応じて state を調整する」書き方。effect で捨てると、
  // 捨てる前の値で 1 回余分に描画する)。捨てた後の描画では draft が null なので、この分岐には入らない。
  if (draft !== null && isSaveReflected) {
    setDraft(null);
  }
  return {
    value: draft === null ? storedValue : draft.value,
    setDraft: (next) => setDraft({ value: next }),
  };
};
