/** Engine factories in one place so server.ts and smoke tests build engines identically. */
import type { GatewayConfig } from "./config.js";
import { makeTts as buildTts } from "./tts.js";
import { makeStt as buildStt } from "./stt.js";

export const makeTts = (config: GatewayConfig["tts"]): ReturnType<typeof buildTts> => buildTts(config);
export const makeStt = (config: GatewayConfig["stt"]): ReturnType<typeof buildStt> => buildStt(config);
