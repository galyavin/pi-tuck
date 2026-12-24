/** Tier lines quote fresh entry ids; normalize them so two runs of the same input compare byte-identical.
 * Matches anywhere in the text, since summaries are escaped single lines. */
export const normalizeTierIds = (text: string): string =>
	text.replace(/#[0-9a-f]{6,10}:/g, '#ID:').replace(/\(source [0-9a-f]{6,10}\)/g, '(source ID)').replace(/first [0-9a-f]{6,10}, last [0-9a-f]{6,10}/g, 'first ID, last ID');
