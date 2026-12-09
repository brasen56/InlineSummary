// =========================
// VectFox Message Source
// =========================
// Tells VectFox (4.1 and later) which messages each summary stands for, so it
// reads a summarised chat as the story it was:
// - EventBase's message numbers stay put when messages are summarised or
//   restored, so its events keep matching the chat.
// - Auto-sync doesn't take a new summary for a new message and read the same
//   story out of it a second time.
// - Ghosting can take out a summary once EventBase has read every message in it.
//
// Adapted from VectFox's tools/public-api-sample/message-source.js. See the
// "Message sources" section of VectFox's Doc/developers/public-api.md.
//
// VectFox calls OriginalsOf for every message, every time it reads the chat.
// So it answers at once, gives the same answer for the same message and
// metadata, and changes nothing it's handed. That's why it reads the store
// itself instead of calling ResolveOriginals(), whose GetStore() creates an
// empty store on a chat that has none.

import { kExtraDataKey, kOriginalMessagesKey } from './common.js';
import { kRefKey, kMetadataStoreKey } from './originals-store.js';

const kMessageSourceCapability = "chat.messageSource";
const kMessageSourceOwner = "InlineSummary";

// What a message stands for, as VectFox asks it:
// - null: an ordinary message, or a summary whose originals are gone (after
//   Flatten, or a dangling ref). VectFox reads it as it is.
// - the original messages: VectFox reads them in its place, and asks about each
//   of them too, so a summary inside a summary works.
export function OriginalsOf(msgObject, { chatMetadata } = {})
{
	// This fork keeps ILS_Data in extra. Upstream InlineSummary 1.2.0+ can keep it
	// on the message itself, so a chat summarised there reads right too.
	const data = msgObject?.extra?.[kExtraDataKey] ?? msgObject?.[kExtraDataKey];
	if (!data)
		return null;

	// Read the way VectFox 3.x's own InlineSummary reader did, so message numbers
	// match the events it wrote: originals embedded in the message (legacy form)
	// first, then the store. A summary with none, or an empty list, is read as
	// its own text.
	const embedded = data[kOriginalMessagesKey];
	if (Array.isArray(embedded) && embedded.length > 0)
		return embedded;

	if (typeof data[kRefKey] === "string")
	{
		const stored = chatMetadata?.[kMetadataStoreKey]?.[data[kRefKey]];
		if (Array.isArray(stored) && stored.length > 0)
			return stored;
	}

	return null;
}

// Registers OriginalsOf with VectFox, once per page load. VectFox puts its
// object on globalThis as soon as its code loads, before it has finished
// starting up, and takes a message source from then on. So: register right
// away when the object is there, else once VectFox says it's ready. A VectFox
// too old for message sources, or no VectFox at all, is left alone.
export function RegisterVectFoxMessageSource(stContext, ilsInstance)
{
	if (ilsInstance.vectfoxMessageSourceRegistered)
		return;
	ilsInstance.vectfoxMessageSourceRegistered = true;

	const register = (vectfox) =>
	{
		if (!vectfox?.capabilities?.includes?.(kMessageSourceCapability))
			return;

		try
		{
			vectfox.chat.registerMessageSource({ owner: kMessageSourceOwner, originalsOf: OriginalsOf });
		}
		catch (err)
		{
			console.error("[ILS] Could not register the VectFox message source:", err);
		}
	};

	if (globalThis.VectFox)
		register(globalThis.VectFox);
	else
		stContext.eventSource.on("vectfox_ready", () => register(globalThis.VectFox));
}
