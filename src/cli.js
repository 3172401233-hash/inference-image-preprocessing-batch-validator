#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { runScenario } from './scenario.js';

const scenarioPath = process.argv[2] ?? 'examples/scenario.json';
const raw = JSON.parse(await readFile(scenarioPath, 'utf8'));
const { view } = await runScenario(raw);
process.stdout.write(`${JSON.stringify(view, null, 2)}\n`);
