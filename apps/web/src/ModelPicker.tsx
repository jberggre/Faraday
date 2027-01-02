// The one menu for who answers, with the "This computer only" switch beside it. A plain select, so that the keyboard
// and a phone's own list work without anything added.
import { useCallback, useEffect, useState } from "react";
import type { ModelTarget, ResourceView } from "@faraday/protocol";
import { apiGet } from "./api.ts";
import { itemText, pickerGroups, targetKey, type PickerChat } from "./modelPickerModel.ts";

/** What can answer, read once and again when asked. */
export function useResources(path = "/resources"): [ResourceView[], () => void] {
  const [resources, setResources] = useState<ResourceView[]>([]);
  const load = useCallback(() => {
    apiGet<ResourceView[]>(path).then(setResources, () => undefined);
  }, [path]);
  useEffect(load, [load]);
  return [resources, load];
}

export function ModelPicker({ resources, target, chat, onPick, onOpen, localOnly, onLocalOnly }: {
  resources: ResourceView[];
  target?: ModelTarget;
  chat: PickerChat;
  onPick: (target: ModelTarget) => void;
  onOpen?: () => void;
  localOnly?: boolean;
  onLocalOnly?: (on: boolean) => void;
}) {
  const groups = pickerGroups(resources, chat);
  const items = groups.flatMap((group) => group.items);
  const value = targetKey(target);
  const picked = items.find((item) => targetKey(item.target) === value);
  const rest = items.filter((item) => item.target.provider !== "auto");
  return (
    <>
      <label className="fa-select-wrap fa-model-picker" title="Who answers this chat">
        <span className="fa-select-label">Model</span>
        <select aria-label="Model" value={value} onFocus={onOpen} onChange={(event) => onPick(items.find((item) => targetKey(item.target) === event.target.value)?.target ?? { provider: "auto" })}>
          <option value="auto">Auto (follows your Fleet cards)</option>
          {target && target.provider !== "auto" && !picked && <option value={value}>{`${target.provider} · ${(target as { model: string }).model}`}</option>}
          {groups.map((group) => {
            const options = group.items.filter((item) => rest.includes(item));
            return options.length === 0 ? null : (
              <optgroup key={group.title} label={group.title}>
                {options.map((item) => (
                  <option key={targetKey(item.target)} value={targetKey(item.target)} disabled={item.disabled}>{itemText(item)}</option>
                ))}
              </optgroup>
            );
          })}
        </select>
      </label>
      {onLocalOnly && (
        <label className="fa-local-switch" title="Nothing from your messages goes online">
          <input type="checkbox" role="switch" checked={localOnly === true} onChange={(event) => onLocalOnly(event.target.checked)} />
          This computer only
        </label>
      )}
      {picked?.disabled && <span className="fa-small-note fa-picker-warning" role="status">{picked.label} can't answer here: {picked.note}.</span>}
    </>
  );
}
