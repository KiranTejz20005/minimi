import type { ToolDefinition } from "../types.js";
import { githubRepoTool, githubSearchTool, packageInfoTool, stackOverflowTool, testRegexTool, vulnerabilitiesTool } from "./developer.js";
import { cryptoPriceTool, financeTool } from "./money.js";
import { booksTool, defineWordTool, hackerNewsTool, papersTool, wikipediaTool } from "./reference.js";
import { tasksTool } from "./tasks.js";
import { randomPickTool, statisticsTool, textStatsTool, transformTextTool } from "./utility.js";
import { archivedPageTool, readFeedTool } from "./web.js";
import { airQualityTool, countryStatsTool, earthquakesTool, findPlaceTool, holidaysTool, weatherHistoryTool } from "./world.js";

/**
 * Specialist tools, built with defineTool (../define.ts). To add one: write it in the file of its group and list it here.
 * The order is part of the cached prompt prefix, so append rather than reshuffle.
 */
export const LIBRARY_TOOLS: ToolDefinition[] = [
  wikipediaTool,
  defineWordTool,
  papersTool,
  booksTool,
  hackerNewsTool,
  readFeedTool,
  archivedPageTool,
  githubRepoTool,
  githubSearchTool,
  packageInfoTool,
  vulnerabilitiesTool,
  stackOverflowTool,
  testRegexTool,
  findPlaceTool,
  airQualityTool,
  weatherHistoryTool,
  holidaysTool,
  earthquakesTool,
  countryStatsTool,
  cryptoPriceTool,
  financeTool,
  textStatsTool,
  transformTextTool,
  randomPickTool,
  statisticsTool,
  tasksTool,
];
