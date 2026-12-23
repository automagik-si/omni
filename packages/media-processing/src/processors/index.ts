/**
 * Media Processors
 *
 * Exports all processor implementations.
 */

export { BaseProcessor } from './base';
export { AudioProcessor, composeOpenAICompatiblePrompt, requestOpenAICompatibleTranscription } from './audio';
export type { OpenAICompatibleTranscription, OpenAICompatibleTranscriptionRequest } from './audio';
export { ImageProcessor } from './image';
export { VideoProcessor } from './video';
export { DocumentProcessor } from './document';
