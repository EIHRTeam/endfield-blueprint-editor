/**
 * Picker for archives holding more than one blueprint.
 *
 * A zip exported from the official blueprint site contains every share code as its own JSON file, and
 * the editor holds one document at a time — so the user has to say which one to open. The dialog is
 * built imperatively, like the other modal surfaces the original script drove, and reuses the
 * stylesheet's `dialog` rules instead of introducing a new look.
 */

export interface PickerItem {
  label: string;
  detail: string;
}

/**
 * Shows the entries and resolves to the chosen index, or null when the user dismisses the dialog.
 *
 * The dialog element is removed on close, so repeated imports never stack surfaces.
 */
export function pickBlueprint(items: PickerItem[], title: string): Promise<number | null> {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.id = 'blueprintPicker';
    const heading = document.createElement('h2');
    heading.textContent = title;
    const hint = document.createElement('p');
    hint.className = 'muted';
    hint.textContent = `压缩包里有 ${items.length} 张蓝图，选择要打开的一张。`;
    const list = document.createElement('div');
    list.className = 'picker-list';

    let settled = false;
    const finish = (value: number | null) => {
      if (settled) return;
      settled = true;
      dialog.close();
      dialog.remove();
      resolve(value);
    };

    for (const [index, item] of items.entries()) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'picker-row';
      const name = document.createElement('strong');
      name.textContent = item.label;
      const detail = document.createElement('span');
      detail.className = 'muted';
      detail.textContent = item.detail;
      button.append(name, detail);
      button.addEventListener('click', () => finish(index));
      list.append(button);
    }

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = '取消';
    cancel.addEventListener('click', () => finish(null));
    // Esc closes the dialog natively; that path has no click event of its own.
    dialog.addEventListener('close', () => finish(null));

    dialog.append(heading, hint, list, cancel);
    document.body.append(dialog);
    dialog.showModal();
  });
}
