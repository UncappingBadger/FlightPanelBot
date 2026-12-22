import { fullSetupCommand, payrollEnabled } from '../../features.js';
import type { Command, ComponentHandler } from '../context.js';
import { ackHandler } from '../acknowledge.js';
import { opsHandler } from '../opsReferral.js';
import { bankingHandler } from '../banking.js';
import { dmHandler, panelHandler } from '../dm.js';
import { pilotHandler } from '../pilotSetup.js';
import { ferryHandler } from '../ferryUi.js';
import { noticesHandler } from '../notices.js';
import { managerHandler } from '../manager/screens.js';
import { payrollHandler } from '../payrollUi.js';
import { payTestHandler } from '../payTestUi.js';
import { safetyHandler } from '../safetyUi.js';
import { profitHandler } from '../profitUi.js';
import { hubsHandler } from '../hubsBoard.js';
import { weatherHandler } from '../weatherBoard.js';
import { commandsCommand } from './commands.js';
import { etaCommand } from './eta.js';
import { fuelCommand } from './fuel.js';
import { helpCommand } from './help.js';
import { hideUnavailableCommand } from './hideunavailable.js';
import { payrollCommand } from './payroll.js';
import { setupCommand } from './setup.js';


/**
 * What is registered as slash commands. Setting up and running the airline is not among them: the owner does it on the settings page, and the people
 * they choose from the task menus. Only a bot run without the host app (the demo, `npm start`) can ask for the `/setup` and `/payroll` commands.
 */
export const commandSet = (withPayroll: boolean, fullSetup = false): Command[] => [...(fullSetup ? [setupCommand] : []), helpCommand, commandsCommand, fuelCommand, etaCommand, hideUnavailableCommand, ...(fullSetup && withPayroll ? [payrollCommand] : [])];

export const handlerSet = (withPayroll: boolean): ComponentHandler[] => [panelHandler, dmHandler, pilotHandler, noticesHandler, profitHandler, weatherHandler, hubsHandler, bankingHandler, safetyHandler, managerHandler, ferryHandler, ackHandler, opsHandler, ...(withPayroll ? [payrollHandler, payTestHandler] : [])];

/** Paying pilots is on unless the person running the bot switched it off (see `src/features.ts`); off, it is neither registered nor handled. */
export const commands: Command[] = commandSet(payrollEnabled(), fullSetupCommand());

export const componentHandlers: ComponentHandler[] = handlerSet(payrollEnabled());
