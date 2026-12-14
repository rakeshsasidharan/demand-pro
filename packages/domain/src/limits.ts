/** Hard limits shared by schemas and by the API (tech spec §4.2, §8.3, §8.4). */
export const MAX_DIMENSION_LEVELS = 10;
/** The generated time dimension always has Year → Quarter → Month → Week. */
export const TIME_DIMENSION_LEVELS = 4;
export const MAX_QUERY_ROWS = 500;
export const MAX_QUERY_MEASURES = 30;
export const MAX_QUERY_PERIODS = 400;
export const MAX_EDITS_PER_REQUEST = 5000;
/** The longest note stored with an override reason (D22). */
export const MAX_NOTE_LENGTH = 500;
/** The most cells one `POST /holds` request may name (tech spec §8.5). */
export const MAX_HOLD_CELLS = 500;
