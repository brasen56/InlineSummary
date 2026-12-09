// SillyTavern - Inline Summary Extension

// =========================
// Constants
// =========================
const kExtraDataKey = "ILS_Data";
const kMessageEstimatedTokenCountKey = "EstimatedTokens";

const kMsgBtnColours = {
	default: null,
	selected: "#4CAF50",
	between: "#FFEB3B",
	clearable: "#2196F3",
};

const kDepthColours = [
	"#FF9AA2",
	"#FFB347",
	"#FFF275",
	"#B5E550",
	"#8EE5D8",
	"#89CFF0",
	"#A28CFF",
	"#FFB7CE",
	"#C7FF8F",
];

// =========================
// Includes/API/Globals
// =========================

import { getGeneratingApi, getGeneratingModel, this_chid, system_avatar, default_avatar } from "../../../../script.js";
import { timestampToMoment } from '../../../../scripts/utils.js';
import { getMessageTimeStamp } from '../../../../scripts/RossAscends-mods.js';
import { power_user } from '../../../../scripts/power-user.js';
import { getRegexedString, regex_placement } from "../../../extensions/regex/engine.js";

import
{
	kSettingsFile,
	ShowError,
	//ShowWarning,
	Sleep,
	SafeJsonStringify,
	GetILSInstance,
	IsOperationLockEngaged,
	GetMessageByIndex
} from './common.js';

import
{
	gSettings,
	LoadSettings,
	UpdateSettingsUI,
	SetupOnSettingChangeEvents
} from './settings.js'

import
{
	MakeSummaryPrompt,
	StartGenerate,
	FinishGenerate,
} from './generate.js'

import
{
	kRefKey,
	IsSummaryMessage,
	ResolveOriginals,
	StoreOriginals,
	ReleaseOriginals,
	MigrateChat,
	GarbageCollectStore,
} from './originals-store.js'

import { RegisterVectFoxMessageSource } from './vectfox-message-source.js'

// =========================
// Helpers
// =========================
function GetDepthColour(depth)
{
	return kDepthColours[depth % kDepthColours.length];
}

function GetDepthColourWithAlpha(depth, alpha)
{
	const alphaHex = Math.round(alpha * 255).toString(16).padStart(2, "0").toUpperCase();
	return GetDepthColour(depth) + alphaHex;
}

function MakeSpinner()
{
	const spinner = document.createElement("div");
	spinner.className = "ils_loading_spinner";
	spinner.innerHTML = '<i class="fa-solid fa-spinner"></i>';

	return spinner;
}

// Shows a yes/no confirmation dialog. Prefers SillyTavern's Popup so it matches
// the UI theme; falls back to the native confirm() if that API is unavailable.
async function ConfirmDialog(title, htmlText)
{
	const stContext = SillyTavern.getContext();
	try
	{
		if (stContext.Popup?.show?.confirm)
			return !!(await stContext.Popup.show.confirm(title, htmlText));
		if (stContext.callGenericPopup && stContext.POPUP_TYPE)
			return !!(await stContext.callGenericPopup(`<h3>${title}</h3>${htmlText}`, stContext.POPUP_TYPE.CONFIRM));
	}
	catch (e)
	{
		console.error("[ILS] Popup failed, falling back to native confirm:", e);
	}
	return window.confirm(title + "\n\n" + htmlText.replaceAll("<br>", "\n").replace(/<[^>]*>/g, ""));
}

// =========================
// Selection Helpers
// =========================
function GetSelection(stContext)
{
	if (!stContext.chatMetadata.ils_selection)
		stContext.chatMetadata.ils_selection = { start: null, end: null };
	return stContext.chatMetadata.ils_selection;
}

function ClearSelection(stContext, refresh = true)
{
	stContext.chatMetadata.ils_selection = { start: null, end: null };
	if (refresh)
		RefreshAllMessageButtons();
}

function IsMsgInRange(msgIndex, selection)
{
	return selection.start !== null
		&& selection.end !== null
		&& msgIndex >= selection.start
		&& msgIndex <= selection.end;
}

function IsValidRangeSelection(selection)
{
	return selection.start !== null
		&& selection.end !== null
		&& (selection.end - selection.start) >= 1;
}

// =========================
// Chat Message Functions
// =========================
function HasOriginalMessages(msgObject)
{
	return IsSummaryMessage(msgObject);
}

// Counts every message that would be discarded by flattening a summary:
// its direct originals plus, recursively, the originals of any nested
// summaries inside them. Cycle-safe via the visited ref set.
function CountFlattenedMessages(msgObject, stContext)
{
	let count = 0;
	const seenRefs = new Set();

	const walk = (msg) =>
	{
		const refId = msg?.extra?.[kExtraDataKey]?.[kRefKey];
		if (typeof refId === "string")
		{
			if (seenRefs.has(refId))
				return;
			seenRefs.add(refId);
		}

		const originals = ResolveOriginals(msg, stContext);
		if (!Array.isArray(originals))
			return;

		for (const orig of originals)
		{
			count++;
			walk(orig);
		}
	};

	walk(msgObject);
	return count;
}

// Returns true if the chat array looks valid and safe to save.
// Prevents writing a 0-byte / empty chat file that would destroy the chat.
function IsChatSafeToSave(stContext)
{
	return Array.isArray(stContext.chat) && stContext.chat.length > 0;
}

// Save + reload guard. On very large chats reloadCurrentChat() can come back
// with fewer messages than were saved (an empty OR partially-loaded chat); any
// saveChat() after that point would overwrite the chat file with the truncated
// chat and destroy it. Returns false (and shows an error) when that happens —
// callers must abort and NOT save again.
async function SaveAndReloadChat(stContext, opName)
{
	// Pre-save guard: never write an empty/corrupted chat.
	if (!IsChatSafeToSave(stContext))
	{
		ShowError("[ILS] Refused to save during " + opName + " because the chat array is empty or invalid.\n"
			+ "This prevents a corrupted/empty file from overwriting the chat on disk.\n"
			+ "Refresh the page (F5) to reload the chat from disk.");
		return false;
	}

	// Deferred, guarded home for store garbage collection. GC is destructive,
	// so it must never run on the chat-open path (where the chat may only be
	// partially loaded). It runs here instead, during an explicit user
	// operation on a chat that is actually loaded. Wrapped so a GC hiccup can
	// never block the save itself — persisting the chat matters more than the
	// housekeeping.
	try
	{
		GarbageCollectStore(stContext);
	}
	catch (e)
	{
		console.error("[ILS] Store garbage collection failed:", e);
	}

	// We just spliced the chat into its final shape; this is exactly the number
	// of messages we are about to write to disk and expect to read back.
	const expectedLength = stContext.chat.length;
	await stContext.saveChat();
	await stContext.reloadCurrentChat();

	// Post-reload guard: the reload must come back with at least as many messages
	// as we saved. A shorter array means the reload was empty or only partially
	// loaded (common on very large chats). The save already wrote the correct
	// file, so we abort here and refuse to let anything save the truncated chat
	// back over it.
	//
	// reloadCurrentChat() can resolve BEFORE the chat array has fully repopulated
	// (async lazy-load), so checking the length immediately gives a false "came
	// back short" that aborts a perfectly good save and reverts the UI to a stale
	// state. Wait for it to settle back to the expected length first; only treat it
	// as truncated if it never recovers within the timeout.
	const freshContext = await WaitForChatReady(expectedLength);
	if (!freshContext)
	{
		const loaded = SillyTavern.getContext()?.chat?.length ?? 0;
		ShowError("[ILS] Chat came back SHORT after reloading during " + opName + ".\n"
			+ "Expected " + expectedLength + " messages but only " + loaded + " loaded.\n"
			+ "The chat was saved correctly before the reload, but to avoid overwriting it "
			+ "with a truncated copy the operation has been aborted. Refresh the page (F5) to reload the chat.");
		return false;
	}
	return true;
}

async function CreateEmptySummaryMessage(originalMessages, stContext)
{
	const summary = {
		is_user: false,
		is_system: false,
		mes: "Generating...",
		extra: {}
	};

	switch (gSettings.summaryNameMode)
	{
		case "user":
			summary.name = stContext.name1;
			summary.is_user = true;
			break;
		case "character":
			summary.name = stContext.name2;
			break;
		case "custom":
		default:
			summary.name = gSettings.summaryName;
			break;
	}

	// Store original messages in chat metadata; the message only carries a ref.
	// Embedding them in extra made SillyTavern's swipe sync structuredClone the
	// whole payload into swipe_info, ballooning the chat file.
	summary.extra[kExtraDataKey] = {};
	summary.extra[kExtraDataKey][kRefKey] = StoreOriginals(stContext, originalMessages);
	summary.extra[kExtraDataKey][kMessageEstimatedTokenCountKey] = await Promise.all(originalMessages.map(item => stContext.getTokenCountAsync(item.mes)));

	return summary;
}

async function BringIntoView(msgIndex)
{
	if (!gSettings.autoScroll)
		return;

	// Still need sleep since 'chat-scrollto' is not 100% reliable
	await Sleep(100);

	const stContext = SillyTavern.getContext();

	// Validate the index is within the current chat bounds.
	// After reloadCurrentChat() the chat array/DOM may not be fully ready yet,
	// which causes "/chat-jump: N. Max index: 0" warnings.
	if (!Array.isArray(stContext.chat) || msgIndex < 0 || msgIndex >= stContext.chat.length)
		return;

	await stContext.executeSlashCommandsWithOptions(`/chat-scrollto ${msgIndex}`);
}

// =========================
// Generation Functions
// =========================

async function SwapToSummaryProfile(stContext, ilsInstance)
{
	const apiMode = stContext.mainApi?.toLowerCase();
	const presetName = gSettings?.apiPresets?.[apiMode] ?? "";

	let useDifferentProfile = gSettings.useDifferentProfile && gSettings.profileName !== "" && gSettings.profileName !== "<None>" && ilsInstance.connProfEnabled;
	let useDifferentApiPreset = gSettings.useDifferentApiPreset && presetName !== "" && ilsInstance.connProfEnabled;

	let success = true;

	let prevProfile = "";
	let prevPreset = "";
	if (useDifferentProfile)
	{
		prevProfile = (await stContext.executeSlashCommandsWithOptions("/profile")).pipe;

		const swapResult = await stContext.executeSlashCommandsWithOptions("/profile " + gSettings.profileName);
		stContext = SillyTavern.getContext(); // Update context just in case
		if (swapResult.isError)
		{
			ShowError("Failed to swap connection profile to:\n" + gSettings.profileName + "\nGeneration Aborted.");
			success = false;
		}
	}

	if (useDifferentApiPreset && success)
	{
		const presetManager = stContext.getPresetManager();
		prevPreset = presetManager.getSelectedPresetName();

		const swapResult = await stContext.executeSlashCommandsWithOptions("/preset " + presetName);
		stContext = SillyTavern.getContext(); // Update context just in case
		if (swapResult.isError)
		{
			ShowError("Failed to swap API Preset " + apiMode + " to:\n" + presetName + "\nGeneration Aborted.");
			success = false;
		}
	}

	return { success, useDifferentProfile, prevProfile, useDifferentApiPreset, prevPreset };
}

async function SwapBackFromSummaryProfile(stContext, useDifferentProfile, prevProfile, useDifferentApiPreset, prevPreset)
{
	if (useDifferentProfile)
	{
		const swapResult = await stContext.executeSlashCommandsWithOptions("/profile " + prevProfile);
		if (swapResult.isError)
		{
			ShowError("Failed to restore connection profile to:\n" + prevProfile + "\nPlease check the profile manually.");
		}
	}

	if (useDifferentApiPreset)
	{
		const swapResult = await stContext.executeSlashCommandsWithOptions("/preset " + prevPreset);
		if (swapResult.isError)
		{
			ShowError("Failed to restore preset to:\n" + prevPreset + "\nPlease check the preset manually.");
		}
	}
}

async function PopulateSummaryMessage(stContext, summaryMsg, msgText, msgReasoning)
{
	const ilsInstance = GetILSInstance();
	const runRegex = (ilsInstance.regexEnabled && gSettings.regexPostGenerate);

	if (msgText != null)
		summaryMsg.mes = runRegex ? getRegexedString(msgText, regex_placement.AI_OUTPUT, { isPrompt: false, isEdit: true, depth: 0 }) : msgText;

	if (msgReasoning != null)
		summaryMsg.extra.reasoning = runRegex ? getRegexedString(msgReasoning, regex_placement.REASONING, { isPrompt: false, isEdit: true, depth: 0 }) : msgReasoning;

	summaryMsg.send_date = getMessageTimeStamp();
	summaryMsg.extra.api = getGeneratingApi();
	summaryMsg.extra.model = getGeneratingModel();
	summaryMsg.extra.token_count = await stContext.getTokenCountAsync(summaryMsg.mes);
}

// After a connection-profile swap SillyTavern reloads the current chat. On a
// large chat that reload is briefly asynchronous: the chat array can be empty or
// partial for a moment. Reading/slicing it during that window yields an empty
// range (a bogus "No messages to summarise") or risks splicing a truncated chat.
// This waits until the chat has reloaded back to at least its expected length and
// returns a fresh context, or null if it never recovers (e.g. an oversized chat
// that always reloads short - the caller must then abort, never corrupt).
async function WaitForChatReady(expectedLength, timeoutMs = 10000)
{
	const start = Date.now();
	while (true)
	{
		const stContext = SillyTavern.getContext();
		if (Array.isArray(stContext.chat) && stContext.chat.length >= expectedLength)
			return stContext;

		if (Date.now() - start >= timeoutMs)
			return null;

		await Sleep(50);
	}
}

async function GenerateSummaryAI()
{
	let stContext = SillyTavern.getContext();
	const selection = GetSelection(stContext);
	if (!IsValidRangeSelection(selection))
		return false;

	const ilsInstance = GetILSInstance()
	if (ilsInstance.operationLock)
		return false;

	ilsInstance.operationLock = true;
	stContext.deactivateSendButtons();

	// Remember the chat length before swapping; the profile swap reloads the chat
	// and we need to know when it has fully come back (see WaitForChatReady).
	const expectedChatLen = stContext.chat.length;

	// Swap Profile
	const { success, useDifferentProfile, prevProfile, useDifferentApiPreset, prevPreset } = await SwapToSummaryProfile(stContext, ilsInstance);

	if (!success)
	{
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
		return false;
	}

	// The profile swap reloads the current chat asynchronously. On large chats the
	// chat array is briefly empty/partial; slicing it now would yield an empty range
	// and a bogus "No messages to summarise" error. Wait for it to settle first.
	stContext = await WaitForChatReady(expectedChatLen);
	if (!stContext)
	{
		ShowError("[ILS] The chat did not finish reloading after switching the summary connection profile, so summarisation was aborted (nothing was changed).\n"
			+ "This usually means the chat file is very large. Shrink the chat, or turn off the summary connection-profile option for this chat.");
		await SwapBackFromSummaryProfile(SillyTavern.getContext(), useDifferentProfile, prevProfile, useDifferentApiPreset, prevPreset);
		SillyTavern.getContext().activateSendButtons();
		ilsInstance.operationLock = false;
		return false;
	}

	// Prepare original messages and prompt from the now-stable chat.
	const originalMessages = stContext.chat.slice(selection.start, selection.end + 1);
	const numMsgAfter = stContext.chat.length - (selection.end + 1);

	if (originalMessages.length === 0)
	{
		ShowError("[ILS] The selected range is empty - nothing to summarise. Re-select the messages and try again.");
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
		return false;
	}

	const { promptOk, promptMsg, promptError } = await MakeSummaryPrompt(selection.start, numMsgAfter, originalMessages, stContext, gSettings);

	if (!promptOk)
	{
		ShowError("Failed to make summary prompt.\n" + promptError);
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
		return false;
	}

	// Start LLM generation asynchronously without awaiting yet
	let genStart = await StartGenerate(stContext, promptMsg, gSettings.tokenLimit);

	// create empty summary message while generation runs
	const newSummaryMsg = await CreateEmptySummaryMessage(originalMessages, stContext);

	// Re-acquire and verify the originals are still exactly where we sliced them
	// before mutating the chat. If anything shifted them (e.g. a late reload), abort
	// cleanly rather than splicing blind and corrupting the chat.
	stContext = SillyTavern.getContext();
	const intact = stContext.chat[selection.start] === originalMessages[0]
		&& stContext.chat[selection.end] === originalMessages[originalMessages.length - 1];

	if (!intact)
	{
		ShowError("[ILS] The chat shifted unexpectedly mid-summarisation, so the summary was not applied (nothing was saved).\n"
			+ "Try again - if it persists on a large chat, turn off the summary connection-profile option.");
		await FinishGenerate(stContext, genStart);
		await SwapBackFromSummaryProfile(stContext, useDifferentProfile, prevProfile, useDifferentApiPreset, prevPreset);
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
		return false;
	}

	// Delete Originals
	stContext.chat.splice(selection.start, originalMessages.length);
	// Insert summary message into chat and save/reload
	stContext.chat.splice(selection.start, 0, newSummaryMsg);

	const summaryRefId = newSummaryMsg.extra[kExtraDataKey][kRefKey];

	if (!await SaveAndReloadChat(stContext, "summarisation"))
	{
		// Still settle the in-flight generation (restores token limits etc.),
		// but do NOT touch or save the chat again.
		await FinishGenerate(stContext, genStart);
		await SwapBackFromSummaryProfile(stContext, useDifferentProfile, prevProfile, useDifferentApiPreset, prevPreset);
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
		return false;
	}

	// The reload rebuilt the chat from disk — re-acquire the context and find
	// our summary message by ref. Indexes can shift while the LLM generates
	// (this used to write the summary over the wrong message).
	stContext = SillyTavern.getContext();
	const FindSummaryIndex = () => stContext.chat.findIndex(m => m?.extra?.[kExtraDataKey]?.[kRefKey] === summaryRefId);

	let summaryIndex = FindSummaryIndex();
	// Don't scroll yet — the chat DOM may not be ready, and BringIntoView now
	// validates bounds. We'll scroll again after the final reload.
	if (summaryIndex > -1)
		await BringIntoView(summaryIndex);

	// Find and update the HTML element for the summary message with a loading spinner
	if (summaryIndex > -1)
	{
		const summaryMsgElement = document.querySelector(`.mes[mesid="${summaryIndex}"]`);
		if (summaryMsgElement)
		{
			const mesTextElement = summaryMsgElement.querySelector(".mes_text");
			if (mesTextElement)
			{
				// Create and insert loading spinner
				// We don't need to delete the spinner as reloading the chat will destroy it for us.
				const spinner = MakeSpinner();
				mesTextElement.innerHTML = "";
				mesTextElement.appendChild(spinner);
			}
		}
	}

	// Now await for the LLM response to complete
	let genResponse = await FinishGenerate(stContext, genStart);

	// Re-locate the summary in case the chat shifted during generation
	stContext = SillyTavern.getContext();
	summaryIndex = FindSummaryIndex();
	if (summaryIndex === -1)
	{
		ShowError("[ILS] Could not find the summary message after generation (was it deleted?).\nThe summary text was not applied.");
		await SwapBackFromSummaryProfile(stContext, useDifferentProfile, prevProfile, useDifferentApiPreset, prevPreset);
		stContext.activateSendButtons();
		ilsInstance.operationLock = false;
		return false;
	}

	await PopulateSummaryMessage(stContext, stContext.chat[summaryIndex], genResponse.mainMsg, genResponse.reasoning);

	await stContext.eventSource.emit("ILS_SummaryAdded", {
		msgIndex: summaryIndex,
		originalMessages,
		isManual: false,
		isRegenerate: false,
	});

	// Persist the cleared selection with the final guarded save. The visible
	// buttons are refreshed after the reload has rebuilt the chat DOM.
	ClearSelection(stContext, false);

	// Save and reload to reflect the final response in the UI
	const finalReloadOk = await SaveAndReloadChat(stContext, "summarisation");

	await SwapBackFromSummaryProfile(stContext, useDifferentProfile, prevProfile, useDifferentApiPreset, prevPreset);

	stContext.activateSendButtons();
	ilsInstance.operationLock = false;

	if (finalReloadOk)
	{
		await BringIntoView(summaryIndex);
		ClearSelection(SillyTavern.getContext());
	}

	return genResponse.isOk && finalReloadOk;
}

async function GenerateSummaryManual()
{
	const stContext = SillyTavern.getContext();
	const selection = GetSelection(stContext);
	if (!IsValidRangeSelection(selection))
		return false;

	const ilsInstance = GetILSInstance();
	if (ilsInstance.operationLock)
		return false;

	ilsInstance.operationLock = true;

	// Prepare original messages and prompt
	const originalMessages = stContext.chat.slice(selection.start, selection.end + 1);

	const newSummaryMsg = await CreateEmptySummaryMessage(originalMessages, stContext);
	newSummaryMsg.mes = "_Manual Summary_\n_Edit and replace this message with a summary_";
	newSummaryMsg.send_date = getMessageTimeStamp();
	newSummaryMsg.extra.api = "custom";
	newSummaryMsg.extra.model = "Inline Summary Extension - Manual Summary";
	newSummaryMsg.extra.token_count = await stContext.getTokenCountAsync(newSummaryMsg.mes);

	// Delete Originals
	stContext.chat.splice(selection.start, originalMessages.length);
	// Add Summary
	stContext.chat.splice(selection.start, 0, newSummaryMsg);

	await stContext.eventSource.emit("ILS_SummaryAdded", {
		msgIndex: selection.start,
		originalMessages,
		isManual: true,
		isRegenerate: false,
	});

	ClearSelection(stContext, false);

	const reloadOk = await SaveAndReloadChat(stContext, "manual summarisation");

	if (reloadOk)
	{
		await BringIntoView(selection.start);
		ClearSelection(SillyTavern.getContext());
	}
	ilsInstance.operationLock = false;

	return reloadOk;
}

// =========================
// Message Action Buttons
// =========================
const kMsgActionButtons = [
	// Select Message Range End
	{
		className: "ils_msg_btn_selectEnd",
		icon: "fa-arrow-right-to-bracket",
		title: "Select Summary End",

		async OnClick(msgIndex)
		{
			if (IsOperationLockEngaged())
				return;

			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			selection.end = msgIndex;
			RefreshAllMessageButtons();

			await stContext.eventSource.emit("ILS_EndMsgSelected", { msgIndex });
		},

		GetColor(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			if (selection.end === null)
				return kMsgBtnColours.default;
			if (msgIndex === selection.end)
				return kMsgBtnColours.selected;
			if (IsMsgInRange(msgIndex, selection))
				return kMsgBtnColours.between;
			return kMsgBtnColours.default;
		}
	},
	// Select Message Range Start
	{
		className: "ils_msg_btn_selectStart",
		icon: "fa-arrow-right-from-bracket",
		title: "Select Summary Start",

		async OnClick(msgIndex)
		{
			if (IsOperationLockEngaged())
				return;

			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			selection.start = msgIndex;
			RefreshAllMessageButtons();

			await stContext.eventSource.emit("ILS_StartMsgSelected", { msgIndex });
		},

		GetColor(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			if (selection.start === null)
				return kMsgBtnColours.default;
			if (msgIndex === selection.start)
				return kMsgBtnColours.selected;
			if (IsMsgInRange(msgIndex, selection))
				return kMsgBtnColours.between;
			return kMsgBtnColours.default;
		}
	},
	// Clear Selection
	{
		className: "ils_msg_btn_clearSel",
		icon: "fa-broom",
		title: "Clear Selection",

		ShowCondition(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			return IsMsgInRange(msgIndex, selection) || selection.start === msgIndex || selection.end === msgIndex;
		},

		async OnClick(msgIndex)
		{
			if (IsOperationLockEngaged())
				return;

			const stContext = SillyTavern.getContext();
			ClearSelection(stContext);

			await stContext.eventSource.emit("ILS_SelectionCleared", {});
		},

		GetColor(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			const canClear = selection.start !== null || selection.end !== null;
			return canClear ? kMsgBtnColours.clearable : kMsgBtnColours.default;
		}
	},
	// Summarise Selected Range - LLM
	{
		className: "ils_msg_btn_summarise",
		icon: "fa-robot",
		title: "Summarise (AI)",

		ShowCondition(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			return IsMsgInRange(msgIndex, selection);
		},

		async OnClick(msgIndex)
		{
			await GenerateSummaryAI();
		},

		GetColor(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			const valid = selection.start !== null && selection.end !== null && selection.end > selection.start;
			return valid ? kMsgBtnColours.selected : kMsgBtnColours.default;
		}
	},
	// Summarise Selected Range - Manual
	{
		className: "ils_msg_btn_summarise_manual",
		icon: "fa-user-tag",
		title: "Summarise (Manual)",

		ShowCondition(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			return IsMsgInRange(msgIndex, selection);
		},

		async OnClick(msgIndex)
		{
			await GenerateSummaryManual();
		},

		GetColor(msgIndex)
		{
			const stContext = SillyTavern.getContext();
			const selection = GetSelection(stContext);
			const valid = selection.start !== null && selection.end !== null && selection.end > selection.start;
			return valid ? kMsgBtnColours.selected : kMsgBtnColours.default;
		}
	},
];

// =========================
// Header Buttons
// =========================
const kHeaderButtons = [
	// Restore Original Messages
	{
		className: "ils_hrd_btn_restore",
		icon: "fa-file-arrow-up",
		title: "Restore Original and Delete Summary",

		async OnClick(msgIndex)
		{
			const ilsInstance = GetILSInstance()
			if (ilsInstance.operationLock)
				return;

			const stContext = SillyTavern.getContext();

			ilsInstance.operationLock = true;
			stContext.deactivateSendButtons();

			await stContext.eventSource.emit("ILS_RestoreOriginalsBegin", { msgIndex });

			const summaryMsg = GetMessageByIndex(msgIndex, stContext);

			// Technically this being false should be an error, since we shouldn't be able to click restore
			// on a message that doesn't have Original Messages.
			const originals = ResolveOriginals(summaryMsg, stContext);
			if (originals)
			{
				stContext.chat.splice(msgIndex + 1, 0, ...originals);
				stContext.chat.splice(msgIndex, 1);
				ReleaseOriginals(summaryMsg, stContext);
			}

			ClearSelection(stContext, false);
			await stContext.eventSource.emit("ILS_RestoreOriginalsEnd", { msgIndex });

			const reloadOk = await SaveAndReloadChat(stContext, "restore");

			stContext.activateSendButtons();
			ilsInstance.operationLock = false;

			if (reloadOk)
			{
				ClearSelection(SillyTavern.getContext());
				await BringIntoView(msgIndex);
			}
		}
	},
	// Regenerate
	{
		className: "ils_hdr_btn_regenerate",
		icon: "fa-robot",
		title: "Re-Summarise (AI)",

		async OnClick(msgIndex)
		{
			let stContext = SillyTavern.getContext();

			const summaryMsg = GetMessageByIndex(msgIndex, stContext);
			if (!HasOriginalMessages(summaryMsg))
				return;

			const ilsInstance = GetILSInstance()
			if (ilsInstance.operationLock)
				return;

			ilsInstance.operationLock = true;
			stContext.deactivateSendButtons();

			// Capture the summary's store ref and the chat length before swapping the
			// connection profile. The swap reloads the chat, which replaces the
			// summaryMsg object captured above (writing to it afterwards would be lost
			// when the live chat is saved) and can momentarily empty the chat.
			const summaryRef = summaryMsg.extra?.[kExtraDataKey]?.[kRefKey];
			const expectedChatLen = stContext.chat.length;

			// Swap Profile
			const { success, useDifferentProfile, prevProfile, useDifferentApiPreset, prevPreset } = await SwapToSummaryProfile(stContext, ilsInstance);

			if (!success)
			{
				stContext.activateSendButtons();
				ilsInstance.operationLock = false;
				return;
			}

			// Wait for the swap's chat reload to settle, then re-find the LIVE summary
			// object by its ref so the regenerated text lands on the message that
			// actually gets saved (not the detached pre-swap copy).
			stContext = await WaitForChatReady(expectedChatLen);
			if (!stContext)
			{
				ShowError("[ILS] The chat did not finish reloading after switching the summary connection profile, so re-summarisation was aborted (nothing was changed).\n"
					+ "This usually means the chat file is very large. Shrink the chat, or turn off the summary connection-profile option for this chat.");
				await SwapBackFromSummaryProfile(SillyTavern.getContext(), useDifferentProfile, prevProfile, useDifferentApiPreset, prevPreset);
				SillyTavern.getContext().activateSendButtons();
				ilsInstance.operationLock = false;
				return;
			}

			let liveIndex = msgIndex;
			if (typeof summaryRef === "string")
				liveIndex = stContext.chat.findIndex(m => m?.extra?.[kExtraDataKey]?.[kRefKey] === summaryRef);
			else if (stContext.chat[msgIndex] !== summaryMsg)
				liveIndex = stContext.chat.indexOf(summaryMsg);

			if (liveIndex === -1 || !IsSummaryMessage(stContext.chat[liveIndex]))
			{
				ShowError("[ILS] Could not re-locate the summary after the profile swap, so re-summarisation was aborted (nothing was changed).");
				await SwapBackFromSummaryProfile(stContext, useDifferentProfile, prevProfile, useDifferentApiPreset, prevPreset);
				stContext.activateSendButtons();
				ilsInstance.operationLock = false;
				return;
			}
			const liveSummaryMsg = stContext.chat[liveIndex];

			const originalMessages = ResolveOriginals(liveSummaryMsg, stContext);
			if (!originalMessages)
			{
				ShowError("[ILS] Could not resolve the original messages for this summary.");
				await SwapBackFromSummaryProfile(stContext, useDifferentProfile, prevProfile, useDifferentApiPreset, prevPreset);
				stContext.activateSendButtons();
				ilsInstance.operationLock = false;
				return;
			}
			const { promptOk, promptMsg, promptError } = await MakeSummaryPrompt(liveIndex, stContext.chat.length - (liveIndex + 1), originalMessages, stContext, gSettings);

			if (!promptOk)
			{
				ShowError("Failed to make summary prompt.\n" + promptError);
				stContext.activateSendButtons();
				ilsInstance.operationLock = false;
				return
			}

			// Start LLM generation asynchronously without awaiting yet
			let genStart = await StartGenerate(stContext, promptMsg, gSettings.tokenLimit);

			liveSummaryMsg.extra[kExtraDataKey][kMessageEstimatedTokenCountKey] = await Promise.all(originalMessages.map(item => stContext.getTokenCountAsync(item.mes)));

			const summaryMsgElement = document.querySelector(`.mes[mesid="${liveIndex}"]`);
			if (summaryMsgElement)
			{
				// Clear reasoning element to make it neater.
				const reasoningElement = summaryMsgElement.querySelector(".mes_reasoning_details");
				if (reasoningElement)
					reasoningElement.remove();

				const mesTextElement = summaryMsgElement.querySelector(".mes_text");
				if (mesTextElement)
				{
					// Create and insert loading spinner
					// We don't need to delete the spinner as reloading the chat will destroy it for us.
					const spinner = MakeSpinner();
					mesTextElement.innerHTML = "";
					mesTextElement.appendChild(spinner);
				}
			}

			// Now await for the LLM response to complete
			let genResponse = await FinishGenerate(stContext, genStart);

			await PopulateSummaryMessage(stContext, liveSummaryMsg, genResponse.mainMsg, genResponse.reasoning);

			await stContext.eventSource.emit("ILS_SummaryAdded", {
				msgIndex: liveIndex,
				originalMessages,
				isManual: false,
				isRegenerate: true,
			});

			// Save and reload to reflect the final response in the UI
			const reloadOk = await SaveAndReloadChat(stContext, "re-summarisation");

			await SwapBackFromSummaryProfile(stContext, useDifferentProfile, prevProfile, useDifferentApiPreset, prevPreset);

			stContext.activateSendButtons();
			ilsInstance.operationLock = false;

			if (reloadOk)
				await BringIntoView(liveIndex);
		}
	},
	// Flatten Summary (keep text, permanently discard stored originals)
	{
		className: "ils_hdr_btn_flatten",
		icon: "fa-layer-group",
		title: "Flatten: Keep Summary Text, Permanently Delete Stored Originals",

		async OnClick(msgIndex)
		{
			const ilsInstance = GetILSInstance();
			if (ilsInstance.operationLock)
				return;

			const stContext = SillyTavern.getContext();
			const summaryMsg = GetMessageByIndex(msgIndex, stContext);
			if (!IsSummaryMessage(summaryMsg))
				return;

			const discardCount = CountFlattenedMessages(summaryMsg, stContext);
			const confirmed = await ConfirmDialog("Flatten Summary?",
				`This keeps the summary text as a normal chat message, but <b>permanently deletes the ${discardCount} original message(s)</b> stored inside it (including any nested summaries and their originals).<br><br>`
				+ `Restore will no longer be possible for this summary. This cannot be undone.`);
			if (!confirmed)
				return;

			ilsInstance.operationLock = true;
			stContext.deactivateSendButtons();

			// Turn the summary into a plain message: drop the ILS data (ref +
			// token estimates). The store entries it referenced — and any
			// entries only reachable through them — become unreferenced, and
			// GarbageCollectStore inside SaveAndReloadChat deletes them.
			delete summaryMsg.extra[kExtraDataKey];

			// Also drop the ref copies SillyTavern's swipe sync put into
			// swipe_info so no stale ILS data lingers on the message.
			if (Array.isArray(summaryMsg.swipe_info))
			{
				for (const swipeInfo of summaryMsg.swipe_info)
				{
					if (swipeInfo?.extra?.[kExtraDataKey])
						delete swipeInfo.extra[kExtraDataKey];
				}
			}

			const reloadOk = await SaveAndReloadChat(stContext, "flatten");

			stContext.activateSendButtons();
			ilsInstance.operationLock = false;

			if (reloadOk)
			{
				ClearSelection(SillyTavern.getContext());
				await BringIntoView(msgIndex);
			}
		}
	},
];

// =========================
// Message Action Button Rendering
// =========================
function RefreshAllMessageButtons()
{
	document.querySelectorAll(".mes").forEach(node =>
	{
		const msgId = Number(node.getAttribute("mesid"));
		if (!isNaN(msgId))
			RefreshMessageElements(node, msgId);
	});
}

function RefreshMessageElements(messageDiv, msgIndex)
{
	const stContext = SillyTavern.getContext();

	const msgObject = GetMessageByIndex(msgIndex, stContext);
	if (!msgObject)
		return;

	kMsgActionButtons.forEach(def =>
	{
		const msgButton = messageDiv.querySelector("." + def.className);
		if (msgButton)
		{
			msgButton.style.display = (def.ShowCondition && !def.ShowCondition(msgIndex)) ? "none" : null;
			msgButton.style.color = def.GetColor ? def.GetColor(msgIndex) : kMsgBtnColours.default;
		}
	});

	const existingOrigMsgDiv = messageDiv.querySelector(".ils_original_messages_root");
	if (HasOriginalMessages(msgObject))
	{
		if (existingOrigMsgDiv)
		{
			// This is a strange one, for some reason we can end up with a div with a wrong `mesid`
			// And just deleting the existing one seems fine too as the refresh is actually called twice
			// I'm guessing one call might be manual, the other caused by the observer?

			// In any case, I think chat refresh may not destroy all ofthe chat message html elements
			// so some retain the original message blocks

			// We do a few sanity checks and delete the blocks if they're invalid

			// Ensure the correct ID
			if (existingOrigMsgDiv.getAttribute("mesid") != msgIndex)
			{
				existingOrigMsgDiv.remove();
				return;
			}

			// Ensure correct message count
			const containerElement = messageDiv.querySelector(".ils_messages_container_root");
			if (containerElement)
			{
				if (containerElement.getAttribute("msgCount") != (ResolveOriginals(msgObject, stContext)?.length ?? 0))
				{
					existingOrigMsgDiv.remove();
					return;
				}
			}
		}
		else
		{
			const newOrigMsgDiv = document.createElement("div");
			newOrigMsgDiv.className = "ils_original_messages_root";
			newOrigMsgDiv.setAttribute("mesid", msgIndex);

			newOrigMsgDiv.appendChild(CreateOriginalMessagesContainer(msgIndex, msgObject));

			messageDiv.querySelector(".mes_block")?.appendChild(newOrigMsgDiv);
		}
	}
	else if (existingOrigMsgDiv)
	{
		existingOrigMsgDiv.remove();
	}
}

// =========================
// Original Message Display Handling
// =========================
function GetMessageFromPath(path, stContext)
{
	if (!Array.isArray(path) || path.length === 0)
		return null;

	const [msgIndex, ...subpath] = path;

	let msg = GetMessageByIndex(msgIndex, stContext);
	if (!msg || !HasOriginalMessages(msg))
		return null;

	for (const index of subpath)
	{
		const originals = ResolveOriginals(msg, stContext);
		if (!originals)
			return null;

		msg = originals[index];
		if (!msg)
			return null;
	}

	return msg;
}

function CreateOriginalMessagesContainer(msgIndex, msgObject, depth = 0, path = [])
{
	const originals = ResolveOriginals(msgObject, SillyTavern.getContext()) ?? [];

	const containerRoot = document.createElement("div");
	containerRoot.setAttribute("msgCount", originals.length);
	containerRoot.className = "ils_messages_container_root";
	containerRoot.style.borderLeft = `2px solid ${GetDepthColour(depth)}`;
	containerRoot.style.paddingLeft = "2px";

	// Header (flex with label on left and expand icon on right)
	const containerHeader = document.createElement("div");
	containerHeader.className = "ils_msg_container_header";
	containerHeader.setAttribute("ils-msg-depth", depth);
	containerHeader.setAttribute("ils-msg-index", msgIndex);
	containerHeader.setAttribute("ils-msg-path", JSON.stringify([...path, msgIndex]));
	containerHeader.style.background = `linear-gradient(90deg, ${GetDepthColourWithAlpha(depth, 0.3)}, transparent)`;
	containerHeader.style.border = `1px solid ${GetDepthColourWithAlpha(depth, 0.18)}`;

	const buttonsDiv = document.createElement("div");
	if (depth === 0)
	{
		kHeaderButtons.forEach(def =>
		{
			const btn = document.createElement("div");
			btn.className = `mes_button fa-solid ${def.icon} interactable ${def.className}`;
			btn.setAttribute("mesid", msgIndex);
			btn.title = def.title;
			btn.tabIndex = 0;

			buttonsDiv.appendChild(btn);
		});
	}
	containerHeader.appendChild(buttonsDiv);

	const headerLabel = document.createElement("div");
	let origTokens = 0;
	let visMsg = 0;
	for (let i = 0; i < originals.length; ++i)
	{
		const msg = originals[i];

		if (msg?.is_system)
			continue;

		visMsg++;

		const cachedTokenCount = msgObject?.extra?.[kExtraDataKey]?.[kMessageEstimatedTokenCountKey]?.[i];
		// token_count does include reasoning, which we do not summarise, so only use it on chats where we do our own maths.
		origTokens += Number((cachedTokenCount == null) ? (msg?.extra?.token_count ?? 0) : cachedTokenCount) || 0;
	}
	headerLabel.textContent = `Original Messages: ${visMsg}/${originals.length} used | ~${origTokens} tokens`;

	const expandIcon = document.createElement("div");
	expandIcon.className = "ils_expand_icon mes_button fa-solid fa-caret-right";

	containerHeader.appendChild(headerLabel);
	containerHeader.appendChild(expandIcon);

	// Contents - Empty by default, filled in when expanding
	const containerContents = document.createElement("div");
	containerContents.className = "ils_msg_container_contents";
	containerContents.setAttribute("ils-msg-depth", depth);

	// Add to root
	containerRoot.appendChild(containerHeader);
	containerRoot.appendChild(containerContents);

	return containerRoot;
}
function OrigMsgHeaderSeparator(depth)
{
	const sep = document.createElement("div");
	sep.className = "ils_separator";
	sep.style.background = `${GetDepthColourWithAlpha(depth, 0.22)}`;
	return sep;
}

function CreateOriginalMessageBody(msgIndex, msgObject, stContext, depth = 0, path = [])
{
	// Main Element
	const messageRoot = document.createElement("div");
	messageRoot.className = "ils_original_message";
	messageRoot.style.border = `1px solid ${GetDepthColourWithAlpha(depth, 0.22)}`;

	// Header
	const headerRow = document.createElement("div");
	headerRow.className = "ils_original_message_header flex-container";
	messageRoot.appendChild(headerRow);

	// Avatar Image
	if (!power_user.hideChatAvatars_enabled)
	{
		const avatarImg = document.createElement("img");
		avatarImg.className = "ils_avi_img";
		if (!msgObject.is_user)
		{
			if (msgObject.force_avatar)
				avatarImg.src = msgObject.force_avatar;
			else if (this_chid === undefined)
				avatarImg.src = system_avatar;
			else if (stContext.characters[this_chid] && stContext.characters[this_chid].avatar !== 'none')
				avatarImg.src = stContext.getThumbnailUrl('avatar', stContext.characters[this_chid].avatar);
			else
				avatarImg.src = default_avatar;
		}
		else if (msgObject.is_user && msgObject.force_avatar)
		{
			avatarImg.src = msgObject.force_avatar;
		}
		headerRow.appendChild(avatarImg);

		headerRow.appendChild(OrigMsgHeaderSeparator(depth));
	}

	// Message Index
	const msgIndexElem = document.createElement("div");
	msgIndexElem.className = "mesIDDisplay";
	msgIndexElem.textContent = `#${msgIndex}`;
	headerRow.appendChild(msgIndexElem);

	headerRow.appendChild(OrigMsgHeaderSeparator(depth));

	// Characetr Name
	const nameSpan = document.createElement("span");
	nameSpan.className = "name_text";
	nameSpan.textContent = msgObject.name || "Unknown";
	headerRow.appendChild(nameSpan);

	headerRow.appendChild(OrigMsgHeaderSeparator(depth));

	// Token Counter
	if (power_user.message_token_count_enabled)
	{
		const tokenDisp = document.createElement("div");
		tokenDisp.className = "tokenCounterDisplay";
		tokenDisp.textContent = (msgObject?.extra?.token_count ?? "--") + "t";
		headerRow.appendChild(tokenDisp);

		headerRow.appendChild(OrigMsgHeaderSeparator(depth));
	}

	// Timestamp
	if (power_user.timestamps_enabled)
	{
		const timestamp = document.createElement("div");
		timestamp.className = "timestamp";
		const momentDate = timestampToMoment(msgObject.send_date);
		timestamp.textContent = momentDate.isValid() ? momentDate.format('LL LT') : '';
		headerRow.appendChild(timestamp);

		headerRow.appendChild(OrigMsgHeaderSeparator(depth));
	}

	// Messae Contents
	const contentDiv = document.createElement("div");
	contentDiv.className = "ils_mes_text";
	messageRoot.appendChild(contentDiv);

	// Check if there are images
	if (Array.isArray(msgObject.extra?.media) && msgObject.extra.media.length > 0)
	{
		const mediaArray = msgObject.extra.media;
		const requestedIndex = Number.isInteger(msgObject.extra.media_index) ? msgObject.extra.media_index : 0;
		const safeIndex = (requestedIndex >= 0 && requestedIndex < mediaArray.length) ? requestedIndex : 0;

		const mediaItem = mediaArray[safeIndex];
		if (mediaItem?.url)
		{
			const imgElem = document.createElement("img");
			imgElem.className = "ils_mes_img";
			imgElem.src = mediaItem.url;
			contentDiv.appendChild(imgElem);
		}
	}
	else
	{
		contentDiv.innerHTML = stContext.messageFormatting(msgObject.mes || "(empty message)", msgObject.name || "Unknown", msgObject.is_system, msgObject.is_user, 0);
	}

	// Add any child messages
	if (HasOriginalMessages(msgObject))
	{
		messageRoot.appendChild(CreateOriginalMessagesContainer(msgIndex, msgObject, depth + 1, path));
	}

	return messageRoot;
}

function HandleMessagesHeaderClick(containerHeaderDiv)
{
	const stContext = SillyTavern.getContext();

	const msgDepth = Number(containerHeaderDiv.getAttribute("ils-msg-depth"));
	const msgIndex = Number(containerHeaderDiv.getAttribute("ils-msg-index"));
	const pathStr = containerHeaderDiv.getAttribute("ils-msg-path");

	if (isNaN(msgDepth) || isNaN(msgIndex))
		return;

	const containerContents = containerHeaderDiv.parentElement.querySelector(".ils_msg_container_contents");
	if (!containerContents)
		return;

	const expandIcon = containerHeaderDiv.querySelector('.ils_expand_icon');

	if (containerContents.childNodes.length === 0)
	{
		let path;
		try
		{
			path = JSON.parse(pathStr);
		}
		catch (e)
		{
			console.error("[ILS] Failed to parse message path:", e);
			return;
		}

		const msgObject = GetMessageFromPath(path, stContext);
		if (!msgObject)
			return;

		const messages = ResolveOriginals(msgObject, stContext) ?? [];

		messages.forEach((orgiMsg, origIndex) =>
		{
			const origMsgBody = CreateOriginalMessageBody(origIndex, orgiMsg, stContext, msgDepth + 1, path);
			if (origMsgBody)
				containerContents.appendChild(origMsgBody);
		});

		if (expandIcon)
			expandIcon.className = "ils_expand_icon mes_button fa-solid fa-caret-down";
	}
	else
	{
		containerContents.innerHTML = "";
		if (expandIcon)
			expandIcon.className = "ils_expand_icon mes_button fa-solid fa-caret-right";
	}
}

// =========================
// Event Handlers
// =========================
function MainClickHandler(e)
{
	// Header Buttons
	for (const def of kHeaderButtons)
	{
		const btn = e.target.closest("." + def.className);
		if (btn)
		{
			const msgIndex = Number(btn.getAttribute("mesid"));
			if (!isNaN(msgIndex))
			{
				def.OnClick(msgIndex);
				return;
			}
		}
	}

	// Header Click
	const containerHeaderDiv = e.target.closest(".ils_msg_container_header");
	if (containerHeaderDiv)
	{
		HandleMessagesHeaderClick(containerHeaderDiv);
		return;
	}

	// Message Action Buttons
	const btn = e.target.closest(".mes_button");
	if (!btn)
		return;

	const messageDiv = e.target.closest(".mes");
	if (!messageDiv)
		return;

	const messageId = Number(messageDiv.getAttribute("mesid"));
	if (isNaN(messageId))
		return;

	for (const def of kMsgActionButtons)
	{
		if (btn.classList.contains(def.className))
		{
			def.OnClick(messageId);
			break;
		}
	}
}

async function OnChatChanged(data)
{
	const stContext = SillyTavern.getContext();
	ClearSelection(stContext);

	// One-time migration of legacy chats: moves originals embedded in message
	// `extra` into the chat metadata store and strips the copies SillyTavern's
	// swipe sync duplicated into swipe_info (which is what bloated chat files).
	//
	// This fires on chat open, when a very large chat may not have finished
	// loading — and we cannot tell a genuinely small chat from a partially
	// loaded one. So we migrate IN MEMORY ONLY and deliberately do NOT save
	// here:
	//   - MigrateChat is non-destructive (additive), so running it on a partial
	//     chat cannot lose data.
	//   - saveChat() on a truncated chat would overwrite the good file, so we
	//     never trigger a save from this path.
	// The in-memory migration is persisted later by the next guarded operation
	// (SaveAndReloadChat) or by SillyTavern's own autosave once the user acts.
	// Destructive store garbage-collection is likewise deferred to those
	// guarded paths.
	const ilsInstance = GetILSInstance();
	if (ilsInstance.operationLock)
		return;
	if (!gSettings.doLegacyRecovery)
		return;

	try
	{
		MigrateChat(stContext);
	}
	catch (e)
	{
		console.error("[ILS] Originals store migration failed:", e);
	}
}

function OnMoreMsgLoaded(data)
{
	RefreshAllMessageButtons();
}

function OnMainApiChanged(data)
{
	UpdateSettingsUI();
}

async function OnMessageEdited(data)
{
	const msgIdx = Number(data);

	const stContext = SillyTavern.getContext();
	const msg = GetMessageByIndex(msgIdx, stContext);

	if (!msg)
		return;

	if (HasOriginalMessages(msg))
		msg.extra.token_count = await stContext.getTokenCountAsync(msg.mes);
}

// =========================
// Slash Command Handling
// =========================
async function SummariseCommand(namedArgs, unnamedArgs)
{
	const stContext = SillyTavern.getContext();
	const selection = GetSelection(stContext);

	const idParams = String(unnamedArgs).split(' ');

	selection.start = idParams[0] ? Math.max(0, parseInt(idParams[0], 10)) : null;
	selection.end = idParams[1] ? Math.min(parseInt(idParams[1], 10), stContext.chat.length - 1) : null;

	if (!IsValidRangeSelection(selection))
	{
		toastr.error("[ILS] Invalid message range: " + String(selection.start) + " - " + String(selection.end));
		ClearSelection(stContext);
		return "";
	}

	const manualMode = String(namedArgs.manual).trim().toLowerCase() == "true";
	if (manualMode)
		await GenerateSummaryManual();
	else
		await GenerateSummaryAI();
	return "";
}

async function RestoreCommand(namedArgs, unnamedArgs)
{
	const idParams = String(unnamedArgs).split(' ');
	let numToRestore = idParams[0] ? Math.max(0, parseInt(idParams[0], 10)) : 0;

	const ilsInstance = GetILSInstance();
	if (ilsInstance.operationLock)
		return "";

	const stContext = SillyTavern.getContext();

	ilsInstance.operationLock = true;
	stContext.deactivateSendButtons();

	let didRestore = false;
	while (numToRestore > 0)
	{
		let lastSummary = -1;
		for (let i = stContext.chat.length - 1; i >= 0; --i)
		{
			if (HasOriginalMessages(stContext.chat[i]))
			{
				lastSummary = i;
				break;
			}
		}
		if (lastSummary > -1)
		{
			const summaryMsg = stContext.chat[lastSummary];
			const originals = ResolveOriginals(summaryMsg, stContext);
			if (!originals)
				break;

			stContext.chat.splice(lastSummary + 1, 0, ...originals);
			stContext.chat.splice(lastSummary, 1);
			ReleaseOriginals(summaryMsg, stContext);
			didRestore = true;
		}
		else
		{
			break;
		}

		--numToRestore;
	}

	let reloadOk = true;
	if (didRestore)
		reloadOk = await SaveAndReloadChat(stContext, "restore");

	stContext.activateSendButtons();
	ilsInstance.operationLock = false;
	if (reloadOk)
		ClearSelection(SillyTavern.getContext());

	return "";
}

async function Experiment1(namedArgs, unnamedArgs)
{
	const idParams = String(unnamedArgs).split(' ');
	const chunkSize = idParams[0] ? Math.max(2, parseInt(idParams[0], 10)) : 2;

	const manualMode = String(namedArgs.manual).trim().toLowerCase() == "true";

	while (true)
	{
		const stContext = SillyTavern.getContext();
		const selection = GetSelection(stContext);

		let lastSummary = -1;
		for (let i = stContext.chat.length - 1; i >= 0; --i)
		{
			if (HasOriginalMessages(stContext.chat[i]))
			{
				lastSummary = i;
				break;
			}
		}

		// Count summarisable messages, skipping over hidden messages
		let summaryFrom = lastSummary + 1;
		let summaryTo = summaryFrom;
		let messageCount = 0;
		for (let i = summaryFrom; (i < stContext.chat.length) && (messageCount < chunkSize); ++i)
		{
			if (!stContext.chat[i].is_system)
				++messageCount;

			summaryTo = i;
		}

		// Not Enough Messages
		if (messageCount < chunkSize)
			break;

		// Count reamining messages, skipping over hidden messages
		let remainingMessages = 0;
		for (let i = summaryTo + 1; i < stContext.chat.length; ++i)
		{
			if (!stContext.chat[i].is_system)
				++remainingMessages;
		}

		// Not Enough Messages
		if (remainingMessages < chunkSize)
			break;

		selection.start = summaryFrom;
		selection.end = summaryTo;

		let isOk = true;
		if (manualMode)
			isOk = await GenerateSummaryManual();
		else
			isOk = await GenerateSummaryAI();

		if (!isOk)
			break;
	}

	return "";
}

async function Experiment2(namedArgs, unnamedArgs)
{
	const idParams = String(unnamedArgs).split(' ');
	const chunkSize = idParams[0] ? Math.max(2, parseInt(idParams[0], 10)) : 2;

	const manualMode = String(namedArgs.manual).trim().toLowerCase() == "true";

	while (true)
	{
		const stContext = SillyTavern.getContext();
		const selection = GetSelection(stContext);

		// Count summarisable messages, skipping over hidden messages
		let summaryFrom = 0;
		let summaryTo = summaryFrom;
		let messageCount = 0;
		for (let i = summaryFrom; (i < stContext.chat.length) && (messageCount < chunkSize); ++i)
		{
			if (!stContext.chat[i].is_system)
				++messageCount;

			summaryTo = i;
		}

		// Not Enough Messages
		if (messageCount < chunkSize)
			break;

		// Count reamining messages, skipping over hidden messages
		let remainingMessages = 0;
		for (let i = summaryTo + 1; i < stContext.chat.length; ++i)
		{
			if (!stContext.chat[i].is_system)
				++remainingMessages;
		}

		// Not Enough Messages
		if (remainingMessages < chunkSize)
			break;

		selection.start = summaryFrom;
		selection.end = summaryTo;

		let isOk = true;
		if (manualMode)
			isOk = await GenerateSummaryManual();
		else
			isOk = await GenerateSummaryAI();

		if (!isOk)
			break;
	}

	return "";
}

// =========================
// Initialise
// =========================
jQuery(async () =>
{
	const stContext = SillyTavern.getContext();
	const ilsInstance = GetILSInstance();

	// First, before any await: VectFox counts it from its next read of the chat.
	RegisterVectFoxMessageSource(stContext, ilsInstance);

	await LoadSettings(stContext);

	// Setup Settings Menu
	const settingsHtml = await $.get(kSettingsFile);

	const $extensions = $("#extensions_settings");
	const $existing = $extensions.find(".inline-summary-settings");
	if ($existing.length > 0)
		$existing.replaceWith(settingsHtml);
	else
		$extensions.append(settingsHtml);

	// Fill In setting values
	await UpdateSettingsUI();

	SetupOnSettingChangeEvents();

	// Message Action Buttons
	const templateContainer = document.querySelector("#message_template .mes_buttons .extraMesButtons");
	if (templateContainer)
	{
		// Prepend buttons, this will result in reverse ordering, but it will be to the left of the button list.
		kMsgActionButtons.forEach(def =>
		{
			if (templateContainer.querySelector("." + def.className))
				return;

			const btn = document.createElement("div");
			btn.className = `mes_button fa-solid ${def.icon} interactable ${def.className}`;
			btn.title = def.title;
			btn.tabIndex = 0;
			btn.style.color = kMsgBtnColours.default;

			templateContainer.prepend(btn);
		});
	}
	else
	{
		console.error("[ILS] Could not find message template to inject buttons");
	}

	// Chat Observer
	const chatContainer = document.getElementById("chat");
	if (chatContainer)
	{
		if (ilsInstance.chatObs)
			ilsInstance.chatObs.disconnect();

		ilsInstance.chatObs = new MutationObserver(mutations =>
		{
			for (const m of mutations)
			{
				for (const node of m.addedNodes)
				{
					if (node.classList?.contains("mes"))
					{
						const msgId = Number(node.getAttribute("mesid"));
						if (!isNaN(msgId))
							RefreshMessageElements(node, msgId);
					}
				}
			}
		});

		ilsInstance.chatObs.observe(chatContainer, { childList: true, subtree: true });
	}
	else
	{
		console.error("[ILS] Failed to setup Observer.")
	}

	// Other Events
	const kEventsToRegister = [
		{ type: stContext.eventTypes.CHAT_CHANGED, handler: OnChatChanged },
		{ type: stContext.eventTypes.MORE_MESSAGES_LOADED, handler: OnMoreMsgLoaded },
		{ type: stContext.eventTypes.MAIN_API_CHANGED, handler: OnMainApiChanged },
		{ type: stContext.eventTypes.MESSAGE_EDITED, handler: OnMessageEdited },
	];

	for (const { type, handler } of kEventsToRegister)
	{
		const flagName = `evt_${type}_registered`;
		if (!ilsInstance[flagName])
		{
			stContext.eventSource.on(type, handler);
			ilsInstance[flagName] = true;
		}
	}

	document.removeEventListener("click", MainClickHandler);
	document.addEventListener("click", MainClickHandler);

	stContext.SlashCommandParser.addCommandObject(stContext.SlashCommand.fromProps({
		name: "ils-summarise",
		callback: SummariseCommand,
		namedArgumentList: [
			stContext.SlashCommandNamedArgument.fromProps({
				name: 'manual',
				description: 'Insert manual summary message instead of using AI.',
				typeList: stContext.ARGUMENT_TYPE.BOOLEAN,
				defaultValue: 'false',
			}),
		],
		unnamedArgumentList: [
			stContext.SlashCommandArgument.fromProps({
				description: 'First message index',
				typeList: stContext.ARGUMENT_TYPE.NUMBER,
				isRequired: true,
			}),
			stContext.SlashCommandArgument.fromProps({
				description: 'Last message index',
				typeList: stContext.ARGUMENT_TYPE.NUMBER,
				isRequired: true,
			}),
		],
		helpString: `
		<div>
			Summarise the specified range of messages using AI. Inclusive range, must be at least 2 mesages long.
		</div>
		<div>
			<strong>Examples:</strong>
			<pre><code class="language-stscript">/ils-summarise 8 16</code></pre>
			<pre><code class="language-stscript">/ils-summarise manual=true 10 20</code></pre>
		</div>
		`
	}));

	stContext.SlashCommandParser.addCommandObject(stContext.SlashCommand.fromProps({
		name: "ils-restore",
		callback: RestoreCommand,
		unnamedArgumentList: [
			stContext.SlashCommandArgument.fromProps({
				description: 'Summaries to restore',
				typeList: stContext.ARGUMENT_TYPE.NUMBER,
				isRequired: true,
			}),
		],
		helpString: `
		<div>
			Restore original messages from specified number of latest summaries.
		</div>
		<div>
			<strong>Examples:</strong>
			<pre><code class="language-stscript">/ils-restore 3</code></pre>
		</div>
		`
	}));

	stContext.SlashCommandParser.addCommandObject(stContext.SlashCommand.fromProps({
		name: "ils-experimental-summarise-linear",
		callback: Experiment1,
		namedArgumentList: [
			stContext.SlashCommandNamedArgument.fromProps({
				name: 'manual',
				description: 'Insert manual summary message instead of using AI.',
				typeList: stContext.ARGUMENT_TYPE.BOOLEAN,
				defaultValue: 'false',
			}),
		],
		unnamedArgumentList: [
			stContext.SlashCommandArgument.fromProps({
				description: 'Param',
				typeList: stContext.ARGUMENT_TYPE.NUMBER,
				isRequired: true,
			}),
		],
		helpString: `
		<div>
			Experimental 1 - Summarise All Linear - Use at your own risk!
		</div>
		<div>
			<strong>Examples:</strong>
			<pre><code class="language-stscript">/ils-experimental-summarise-linear 10</code></pre>
			<pre><code class="language-stscript">/ils-experimental-summarise-linear manual=true 10</code></pre>
		</div>
		`
	}));

	stContext.SlashCommandParser.addCommandObject(stContext.SlashCommand.fromProps({
		name: "ils-experimental-summarise-stacked",
		callback: Experiment2,
		namedArgumentList: [
			stContext.SlashCommandNamedArgument.fromProps({
				name: 'manual',
				description: 'Insert manual summary message instead of using AI.',
				typeList: stContext.ARGUMENT_TYPE.BOOLEAN,
				defaultValue: 'false',
			}),
		],
		unnamedArgumentList: [
			stContext.SlashCommandArgument.fromProps({
				description: 'Param',
				typeList: stContext.ARGUMENT_TYPE.NUMBER,
				isRequired: true,
			}),
		],
		helpString: `
		<div>
			Experimental 2 - Summarise All Stacked - Use at your own risk!
		</div>
		<div>
			<strong>Examples:</strong>
			<pre><code class="language-stscript">/ils-experimental-summarise-stacked 10</code></pre>
			<pre><code class="language-stscript">/ils-experimental-summarise-stacked manual=true 10</code></pre>
		</div>
		`
	}));

	console.log("[ILS] Inline Summary - Ready");
});
