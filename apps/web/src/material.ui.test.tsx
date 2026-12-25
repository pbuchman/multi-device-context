// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { Command, DialogActions, SettingsScreen, SettingsSection, SettingSwitch, SettingValue } from "./material.js";

afterEach(cleanup);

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
