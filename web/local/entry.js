import { start } from '/ui.js';
import { model } from './model.js';
import { workbench } from './workbench.js';
import { configuration } from './configuration.js';
model.workbench = workbench;
model.configuration = configuration;
start(model);
