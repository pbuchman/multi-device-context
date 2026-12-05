// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { VoiceDictionaryPanel } from "./voice-dictionary.js";
import { PublishFailure } from "./outbox.js";
import type { VoiceDictionary } from "@mdc/contracts";

it("finds an entry beyond the initial page and preserves the edit through a stale revision", async () => {
  const entries = Array.from({ length: 270 }, (_, index) => ({ content: `Example ${index}`, sounds_like: [`Name ${index}`] }));
  const getVoiceDictionary = vi.fn(async () => ({ revision: 1, entries }));
  getVoiceDictionary.mockResolvedValueOnce({ revision: 1, entries }).mockResolvedValueOnce({ revision: 2, entries });
  const setVoiceDictionary = vi.fn(async (value: VoiceDictionary) => ({ ...value, revision: value.revision + 1 }));
  setVoiceDictionary.mockRejectedValueOnce(new PublishFailure("Conflict", false, 0, { httpStatus: 409 }));
  render(<VoiceDictionaryPanel service={{ getVoiceDictionary, setVoiceDictionary }} online allowed />);
  const search = await screen.findByRole("searchbox", { name: "Find an entry" });
  expect(screen.queryByRole("button", { name: "Edit Example 269" })).toBeNull();
  fireEvent.change(search, { target: { value: "Name 269" } });
  fireEvent.click(screen.getByRole("button", { name: "Edit Example 269" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Spelling" }), { target: { value: "Example Two Six Nine" } });
  fireEvent.click(screen.getByRole("button", { name: "Save entry" }));
  await screen.findByText(/changed on another device/);
  expect((screen.getByRole("textbox", { name: "Spelling" }) as HTMLInputElement).value).toBe("Example Two Six Nine");
  fireEvent.click(screen.getByRole("button", { name: "Save entry" }));
  await screen.findByText("Dictionary entry saved.");
  expect(setVoiceDictionary.mock.calls[0]?.[0].revision).toBe(1);
  expect(setVoiceDictionary.mock.calls[1]?.[0].revision).toBe(2);
  expect(setVoiceDictionary.mock.calls[1]?.[0].entries).toContainEqual({ content: "Example Two Six Nine", sounds_like: ["Name 269"] });
});

it("shows the access explanation without asking for private words in own-context mode", async () => {
  const getVoiceDictionary = vi.fn(async () => ({ revision: 0, entries: [] }));
  render(<VoiceDictionaryPanel service={{ getVoiceDictionary, setVoiceDictionary: vi.fn() }} online allowed={false} />);
  await waitFor(() => expect(screen.getByText(/devices with access to all chats/)).toBeTruthy());
  expect(getVoiceDictionary).not.toHaveBeenCalled();
});
