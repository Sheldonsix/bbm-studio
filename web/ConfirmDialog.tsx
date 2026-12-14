import { tw, buttons } from './twind';
import { useEffect, useRef } from 'react';

export interface Confirmation {
  title: string;
  message: string;
  resolve: (confirmed: boolean) => void;
}
export function ConfirmDialog({
  value,
  onClose,
}: {
  value?: Confirmation;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    if (value && !dialog.open) {
      dialog.returnValue = '';
      dialog.showModal();
    }
    if (!value && dialog.open) {
      dialog.close();
    }
  }, [value]);
  return (
    <dialog
      id="confirm-dialog"
      aria-labelledby="confirm-title"
      aria-describedby="confirm-message"
      ref={ref}
      onClose={() => {
        value?.resolve(ref.current!.returnValue === 'confirm');
        onClose();
      }}
    >
      <form method="dialog">
        <h2 id="confirm-title">{value?.title}</h2>
        <p id="confirm-message">{value?.message}</p>
        <div className={tw('flex justify-end gap-[10px]')}>
          <button
            value="cancel"
            className={tw(`${buttons.base} ${buttons.secondary}`)}
            autoFocus
          >
            取消
          </button>
          <button
            value="confirm"
            className={tw(`${buttons.base} ${buttons.primary}`)}
          >
            确定
          </button>
        </div>
      </form>
    </dialog>
  );
}
