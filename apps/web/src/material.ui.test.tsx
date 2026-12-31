// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { Command, CommandGroup, DialogActions, SettingsScreen, SettingsSection, SettingSwitch, SettingValue, readTheme } from "./material.js";

afterEach(cleanup);

it("honors the shared appearance preference even outside the workspace", () => {
  const read = vi.spyOn(Storage.prototype, "getItem");
  try {
    for (const scheme of ["light", "dark", "system"]) {
      read.mockReturnValueOnce(scheme);
      expect(readTheme()).toBe(scheme);
      expect(read).toHaveBeenLastCalledWith("mdc-theme");
    }
    read.mockReturnValueOnce("other");
    expect(readTheme()).toBe("system");
    read.mockImplementationOnce(() => { throw new DOMException("Storage blocked"); });
    expect(readTheme()).toBe("system");
  } finally {
    read.mockRestore();
  }
});

it("keeps connected commands independent when an action is unavailable", async () => {
  const user = userEvent.setup();
  const send = vi.fn();
  const record = vi.fn();
  function Actions({ voice }: { voice: boolean }) {
    return <CommandGroup label="Message actions">
      {voice && <Command intent="mic" onClick={record}>Record</Command>}
      <Command intent="send" onClick={send}>Send</Command>
    </CommandGroup>;
  }
  const view = render(<Actions voice />);
  const group = screen.getByRole("group", { name: "Message actions" });
  await user.tab();
  expect(document.activeElement).toBe(group.firstElementChild);
  await user.tab();
  const button = screen.getByRole("button", { name: "Send" });
  expect(document.activeElement).toBe(button);
  view.rerender(<Actions voice={false} />);
  expect(group.childElementCount).toBe(1);
  expect(document.activeElement).toBe(button);
  await user.keyboard("{Enter}");
  expect(send).toHaveBeenCalledTimes(1);
  expect(record).not.toHaveBeenCalled();
});

function Example() {
  const [preview, setPreview] = useState(true);
  return <SettingsScreen title="Messages">
    <SettingsSection title="Display">
      <SettingSwitch label="Show previews" checked={preview} onChange={setPreview} />
      <SettingValue label="Device" value="Work laptop" />
    </SettingsSection>
  </SettingsScreen>;
}

it("applies one immediate change and resets on recreation", async () => {
  const user = userEvent.setup();
  const view = render(<Example />);
  const find = () => screen.getByRole<HTMLInputElement>("switch", { name: "Show previews" });
  expect(find().checked).toBe(true);
  await user.click(screen.getByText("Show previews"));
  expect(find().checked).toBe(false);
  await user.keyboard(" ");
  expect(find().checked).toBe(true);
  await user.click(find());
  expect(find().checked).toBe(false);
  view.unmount();
  render(<Example />);
  expect(find().checked).toBe(true);
});

it("only submits with explicit submit intent", async () => {
  const user = userEvent.setup();
  const submit = vi.fn();
  render(<form onSubmit={event => { event.preventDefault(); submit(); }}>
    <DialogActions><Command>Cancel</Command><Command intent="submit">Save</Command></DialogActions>
  </form>);
  await user.click(screen.getByText("Cancel"));
  expect(submit).not.toHaveBeenCalled();
  await user.click(screen.getByText("Save"));
  expect(submit).toHaveBeenCalledTimes(1);
});

it("keeps the switch name stable and associates its own disclosure", () => {
  render(<>
    <SettingSwitch label="Titles" description="Sends text" checked={false} onChange={vi.fn()} />
    <SettingSwitch label="Launch" description="Desktop only" checked={false} disabled onChange={vi.fn()} />
  </>);
  expect(screen.getByRole("switch", { name: "Titles", description: "Sends text" })).toBeTruthy();
  expect(screen.getByRole("switch", { name: "Launch", description: "Desktop only" })).toBeTruthy();
});
