'use strict';

import {
  API,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  Service,
  Characteristic,
} from 'homebridge';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import {
  ElkInput,
  ElkContact,
  ElkMotion,
  ElkSmoke,
  ElkCO,
  ElkCO2,
  ElkOutput,
  ElkTask,
  ElkPanel,
  ElkGarageDoor,
  ElkTemperature,
} from './accessories/index';
import { Elk, PhysicalStatus, ZoneChangeUpdate } from 'elkmon2';
import {
  ElkAreaConfig,
  ElkPlatformConfig,
  ElkZone,
  GarageDoor,
  ElkZoneType,
  ElkZoneDevice,
  PanelDefinition,
  ElkItem,
  ElkGarageDoorDevice,
} from './types/types';
import { ElkLeak } from './accessories/ElkLeak';

/** Formats an error from elkmon2 or elsewhere (Error objects, or strings from older code paths) for logging. */
function describeError(err: unknown): string {
  return err instanceof Error ? err.message : `${err}`;
}

/**
 * Represents the Homebridge dynamic platform plugin for integrating Elk M1 security panels.
 *
 * The `ElkM1Platform` class manages the connection to the Elk M1 panel, discovers and registers Homebridge accessories
 * (such as zones, outputs, tasks, and garage doors), and handles communication and state updates between the Elk M1 system
 * and Homebridge.
 *
 * Key responsibilities:
 * - Establishes and maintains a TCP connection to the Elk M1 panel.
 * - Discovers and registers Homebridge accessories based on the Elk M1 configuration and panel state.
 * - Handles Homebridge lifecycle events, such as restoring cached accessories and launching discovery after startup.
 * - Listens for and processes Elk M1 events, updating accessory state accordingly.
 * - Implements retry logic for connection failures with exponential backoff.
 *
 * @remarks
 * This class is intended to be used as a Homebridge dynamic platform plugin. It expects a configuration object
 * conforming to `ElkPlatformConfig` and interacts with the Homebridge API.
 *
 * @example
 * // Example usage in Homebridge platform registration:
 * homebridge.registerPlatform('homebridge-elkm1', 'ElkM1Platform', ElkM1Platform);
 *
 * @see {@link https://github.com/homebridge/homebridge} for Homebridge platform plugin documentation.
 */
export class ElkM1Platform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  // this is used to track restored cached accessories
  public readonly accessories: PlatformAccessory[] = [];

  private elkAddress: string;
  private elkPort: number;
  private areaConfigs: ElkAreaConfig[] = [];
  private includedTasks: number[] = [];
  private includedOutputs: number[] = [];
  private zoneTypes: Record<number, ElkZone> = {};
  private zoneTexts: Record<number, string> = {};
  private garageDoors: Record<number, GarageDoor> = {};
  private elk: Elk;
  private zoneAccessories: Record<number, ElkInput> = {};
  private garageDoorAccessories: ElkGarageDoor[] = [];

  private readonly initialRetryDelay = 5000;
  private readonly maxRetryDelay = 30000;
  private readonly connectTimeout = 30000;
  private readonly idleTimeout = 90000;
  private retryDelay = this.initialRetryDelay;
  private retryTimer?: NodeJS.Timeout;
  private temperatureTimer?: NodeJS.Timeout;
  // Accessory handlers by UUID. Handlers subscribe to panel events, so each is created once and reused on reconnect.
  private readonly handlers = new Map<string, unknown>();
  private hasTemperatureZone = false;
  private connecting = false;
  private connected = false;
  // True from a completed startup until the connection is lost. While false, accessories report "No Response".
  private available = false;

  /**
   * Constructs a new instance of the platform, initializing configuration, logging, and Homebridge API references.
   *
   * - Sets up area, task, output, and zone type configurations from the provided config.
   * - Initializes garage door configurations if present.
   * - Instantiates the Elk connection and sets up event listeners for connection, zone changes, generic messages, and errors.
   * - Handles Homebridge's `didFinishLaunching` event to trigger connection logic.
   *
   * @param log Logger instance for logging platform events.
   * @param config Platform configuration object, including Elk connection details and accessory settings.
   * @param api Homebridge API instance for registering services and characteristics.
   */
  constructor(
    public readonly log: Logger,
    public readonly config: ElkPlatformConfig,
    public readonly api: API,
  ) {
    this.log.debug('Finished initializing platform:', this.config.name);

    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    this.elkAddress = this.config.elkAddress;
    this.elkPort = this.config.elkPort;
    if (this.config.areas) {
      this.areaConfigs = this.config.areas;
    } else {
      if (this.config.area && this.config.keypadCode) {
        const areaConfig: ElkAreaConfig = {
          area: this.config.area,
          keypadCode: this.config.keypadCode,
        };
        this.areaConfigs = [areaConfig];
      } else {
        this.log.error(
          'No areas defined in config.json.  Please define at least one area.',
        );
      }
    }
    this.includedTasks = this.config.includedTasks ?? [];
    this.includedOutputs = this.config.includedOutputs ?? [];
    if (this.config.zoneTypes) {
      if (Array.isArray(this.config.zoneTypes)) {
        this.zoneTypes = Object.fromEntries(
          this.config.zoneTypes.map((zone) => [zone.zoneNumber, zone]),
        );
      } else {
        this.log.error(
          'zoneTypes in config.json is not an array.  This is not supported in version 4.0.0 and later.',
        );
      }
    }

    if (Array.isArray(this.config.garageDoors)) {
      this.config.garageDoors.forEach((door) => {
        this.garageDoors[door.stateZone] = door;
      });
    }

    const secure = this.config.secure ?? false;
    const { userName, password } = this.config;

    this.elk = new Elk(this.elkPort, this.elkAddress, {
      secure,
      userName,
      password,
      connectTimeout: this.connectTimeout,
      // The M1XEP sends an XK message every 30s; three missed means the connection is dead.
      idleTimeout: this.idleTimeout,
    });

    this.elk.on('connected', () => {
      this.connecting = false;
      this.connected = true;
      this.discoverDevices();
    });

    this.elk.on('ZC', (msg) => {
      this.log.debug(msg);
      const accessory = this.zoneAccessories[msg.id];
      accessory?.setStatusFromMessage(msg);

      for (const door of this.garageDoorAccessories) {
        if (msg.id === door.stateZone) {
          door.setState(msg);
        } else if (msg.id === door.obstructionZone) {
          door.setObstructionStatus(msg);
        }
      }
    });

    this.elk.on('*', (message) => {
      this.log.debug(message);
    });

    // Every way the connection can fail ends up in handleDisconnect(), which schedules a single retry.
    // A failure usually produces both 'error' and 'end'; handleDisconnect() ignores the duplicate.
    this.elk.on('error', (err) => {
      this.log.error(`Elk M1 connection error: ${describeError(err)}`);
      this.handleDisconnect();
    });

    this.elk.on('end', () => {
      this.log.warn('Connection to Elk M1 closed');
      this.handleDisconnect();
    });

    this.elk.on('parseError', (err, line) => {
      this.log.debug(`Ignoring malformed message from Elk M1 (${describeError(err)}): ${line}`);
    });

    // When this event is fired it means Homebridge has restored all cached accessories from disk.
    // Dynamic Platform plugins should only register new accessories after this event was fired,
    // in order to ensure they weren't added to homebridge already. This event can also be used
    // to start discovery of new accessories.
    this.api.on('didFinishLaunching', () => {
      log.debug('Executed didFinishLaunching callback');
      this.connect();
    });
  }

  /**
   * This function is invoked when homebridge restores cached accessories from disk at startup.
   * It should be used to setup event handlers for characteristics and update respective values.
   */
  configureAccessory(accessory: PlatformAccessory) {
    this.log.info('Loading accessory from cache:', accessory.displayName);

    // add the restored accessory to the accessories cache so we can track if it has already been registered
    this.accessories.push(accessory);

    // Until startup completes and its handler takes over, report "No Response" rather than the cached values,
    // which may be long out of date (e.g. Homebridge restarting after a power cut, before the panel is back).
    const unavailable = new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    for (const service of accessory.services) {
      if (service.UUID === this.Service.AccessoryInformation.UUID) {
        continue;
      }
      for (const characteristic of service.characteristics) {
        if (characteristic.UUID !== this.Characteristic.Name.UUID) {
          characteristic.updateValue(unavailable);
        }
      }
    }
  }

  /**
   * Discovers and initializes devices connected to the Elk M1 panel.
   *
   * This method performs the following actions:
   * - Requests the current zone status report from the Elk M1 panel.
   * - Retrieves and adds area panels based on configured areas, including their text descriptions.
   * - Requests and stores descriptions for all zones.
   * - Requests and adds included tasks with their descriptions.
   * - Requests and adds included outputs with their descriptions.
   * - Adds configured zones that are not unconfigured and have a defined type.
   * - Initializes the state and obstruction status for garage door accessories.
   * - Requests the current arming status from the panel.
   * - Handles errors by logging them, disconnecting, and attempting to reconnect.
   *
   * @returns {Promise<void>} A promise that resolves when device discovery and initialization is complete.
   * @throws Will log and handle any errors encountered during the discovery process.
   */
  async discoverDevices() {
    this.log.info('***Connected***');
    try {
      const response = await this.elk.requestZoneStatusReport();

      this.log.debug('Requesting area description');
      for (const areaConfig of this.areaConfigs) {
        const areaText = await this.elk.requestTextDescription(
          areaConfig.area,
          1,
        );
        const device = {
          area: areaConfig.area,
          keypadCode: areaConfig.keypadCode,
          name: areaText.description,
          elk: this.elk,
        } satisfies PanelDefinition;
        this.log.debug(
          `Adding panel for area ${areaConfig.area} named ${areaText.description}`,
        );
        this.addPanel(device);
      }

      this.log.debug('Requesting zone descriptions');

      const zoneText = await this.elk.requestTextDescriptionAll(0);
      this.log.debug('Received zone descriptions');
      this.zoneTexts = {};
      for (let i = 0; i < zoneText.length; i++) {
        const td = zoneText[i];
        this.zoneTexts[td.id] = td.description;
      }

      this.log.debug('Requesting task descriptions');
      const taskText = await this.elk.requestTextDescriptionAll(5);
      this.log.debug('Received task descriptions');

      for (let i = 0; i < taskText.length; i++) {
        const td = taskText[i];
        if (this.includedTasks.includes(td.id)) {
          const device = {
            id: td.id,
            name: td.description,
            displayName: td.description,
            elk: this.elk,
          };
          this.addTask(device);
        }
      }

      this.log.debug('Requesting output descriptions');
      const outputText = await this.elk.requestTextDescriptionAll(4);

      this.log.debug('Received output descriptions');
      for (let i = 0; i < outputText.length; i++) {
        const td = outputText[i];
        if (this.includedOutputs.includes(td.id)) {
          const device = {
            id: td.id,
            name: td.description,
            displayName: td.description,
            elk: this.elk,
          };
          this.addOutput(device);
        }
      }

      for (const zone of response.zones) {
        if (
          zone.physicalStatus !== PhysicalStatus.Unconfigured &&
          this.zoneTypes[zone.id]
        ) {
          this.addZone(zone as ZoneChangeUpdate);
        }
      }

      if (this.hasTemperatureZone) {
        this.requestTemperature(); // Get initial temperature values
        if (!this.temperatureTimer) {
          this.log.debug('Starting periodic temperature requests');
          this.temperatureTimer = setInterval(() => this.requestTemperature(), 60 * 1000); // every 1 minute
        }
      } else {
        this.log.debug('No temperature zones configured');
      }
        
      this.log.debug('Checking initial garage door states');
      
      for (const garageDoor of this.garageDoorAccessories) {
        if (garageDoor.stateZone !== undefined) {
          garageDoor.setState(response.zones[garageDoor.stateZone - 1]);
        } else {
          this.log.debug(`Unable to set state of ${garageDoor.name}`);
        }

        if (garageDoor.obstructionZone !== undefined) {
          garageDoor.setObstructionStatus(
            response.zones[garageDoor.obstructionZone],
          );
        }
      }
      this.log.debug('Requesting arming status');
      // The panel accessories update from the AS reply via their own listeners.
      this.elk.requestArmingStatus().catch((err) => {
        this.log.warn(`Unable to request arming status: ${describeError(err)}`);
      });
      // Only a fully successful startup resets the backoff, so repeated failures after connecting still back off.
      this.retryDelay = this.initialRetryDelay;
      this.available = true;
      this.log.info('Startup complete');
    } catch (error) {
      this.log.error(`Error retrieving data from M1 panel: ${describeError(error)}`);
      this.handleDisconnect();
    }
  }

  /** Requests current temperatures; the temperature accessories update from the reply via their own listeners. */
  private requestTemperature() {
    this.elk.requestTemperature().catch((err) => {
      this.log.debug(`Unable to request temperatures: ${describeError(err)}`);
    });
  }

  /**
   * Adds a zone accessory to the platform based on the provided zone update information.
   *
   * This method determines the type of the zone (e.g., contact, motion, smoke, CO, CO2, leak, garage door)
   * and creates the appropriate accessory using the corresponding handler. For garage door zones, it checks
   * for a matching garage door definition before adding the accessory. If the zone type is unsupported or
   * a required definition is missing, a warning is logged.
   *
   * @param zone - The update information for the zone, including its ID, physical status, and logical state.
   */
  addZone(zone: ZoneChangeUpdate) {
    const td = this.zoneTexts[zone.id];

    this.log.debug(
      `Adding zone ${td} ${zone.id} ${zone.physicalStatus} ${zone.logicalState}`,
    );
    const configZone = this.zoneTypes[zone.id];

    const device = {
      name: td,
      id: zone.id,
      elk: this.elk,
      zoneType: configZone.zoneType,
      tamperType: configZone.tamperType,
    } satisfies ElkZoneDevice;
    switch (configZone.zoneType) {
    case ElkZoneType.contact:
      this.addInputAccessory(device, zone, ElkContact);
      break;

    case ElkZoneType.motion:
      this.addInputAccessory(device, zone, ElkMotion);
      break;

    case ElkZoneType.smoke:
      this.addInputAccessory(device, zone, ElkSmoke);
      break;
    case ElkZoneType.co:
      this.addInputAccessory(device, zone, ElkCO);
      break;
    case ElkZoneType.co2:
      this.addInputAccessory(device, zone, ElkCO2);
      break;

    case ElkZoneType.leak:
      this.addInputAccessory(device, zone, ElkLeak);
      break;

    case ElkZoneType.garageDoor:
      if (this.garageDoors[`${zone.id}`]) {
        const garageDoor = this.garageDoors[zone.id];
        const device = {
          name: garageDoor.name,
          id: zone.id,
          elk: this.elk,
          garageDoor: garageDoor,
        };
        this.addGarageDoor(device);
      } else {
        this.log.warn(
          `Zone ${zone.id} is of type garage door, but no matching garage door definition was found`,
        );
      }
      break;
    case ElkZoneType.temperature:
      this.addTemperatureZone(device);
      break;
    default:
      this.log.warn(
        `Zone ${zone.id} is of unsupported type ${configZone.zoneType}`,
      );
    }
  }

  /**
   * Adds the security system accessory for an area (or reuses it after a reconnect).
   *
   * @param device - The definition of the panel to add, containing its configuration and metadata.
   */
  addPanel(device: PanelDefinition) {
    const uuid = this.api.hap.uuid.generate(`ElkPanel${device.area}`);
    this.getOrCreateHandler(uuid, device.name, 'panel', device, (accessory) => new ElkPanel(this, accessory));
  }

  /**
   * Adds a switch accessory for an M1 output (or reuses it after a reconnect).
   *
   * @param device - The ElkItem representing the output device to add.
   */
  addOutput(device: ElkItem) {
    const uuid = this.api.hap.uuid.generate(`Output${device.id}`);
    this.getOrCreateHandler(uuid, device.name, 'output', device, (accessory) => new ElkOutput(this, accessory));
  }

  /**
   * Adds a temperature sensor accessory for an M1ZTS zone (or reuses it after a reconnect).
   *
   * @param device - The ElkZoneDevice representing the temperature zone to add.
   */
  addTemperatureZone(device: ElkZoneDevice) {
    this.hasTemperatureZone = true;
    const uuid = this.api.hap.uuid.generate(`Temperature${device.id}`);
    this.getOrCreateHandler(uuid, device.name, 'temperature sensor', device, (accessory) => new ElkTemperature(this, accessory));
  }

  /**
   * Adds a momentary switch accessory for an M1 task (or reuses it after a reconnect).
   *
   * @param device - The ElkItem device to add as a task accessory.
   */
  addTask(device: ElkItem) {
    const uuid = this.api.hap.uuid.generate(`Task${device.id}`);
    this.getOrCreateHandler(uuid, device.name, 'task', device, (accessory) => new ElkTask(this, accessory));
  }

  /**
   * Adds an input accessory (contact, motion, smoke, CO, CO2, or leak sensor) for a zone, or reuses it after a
   * reconnect, and updates it with the zone's current status.
   *
   * @param device - The Elk zone device to associate with the accessory.
   * @param zoneStatus - The current status of the zone.
   * @param inputType - The class of input accessory to add (e.g., ElkContact, ElkMotion, etc.).
   */
  addInputAccessory(
    device: ElkZoneDevice,
    zoneStatus: ZoneChangeUpdate,
    inputType:
      | typeof ElkContact
      | typeof ElkMotion
      | typeof ElkSmoke
      | typeof ElkCO
      | typeof ElkCO2
      | typeof ElkLeak,
  ) {
    // The UUID prefix must not change, or existing HomeKit accessories are orphaned.
    const uuid = this.api.hap.uuid.generate(`${inputType.INPUT_TYPE}${device.id}`);
    const input = this.getOrCreateHandler<ElkInput>(
      uuid, device.name, 'accessory', device, (accessory) => new inputType(this, accessory));
    input.setStatusFromMessage(zoneStatus);
    this.zoneAccessories[device.id] = input;
  }

  /**
   * Adds a garage door accessory (or reuses it after a reconnect).
   *
   * @param device - The ElkGarageDoorDevice to add as an accessory.
   */
  addGarageDoor(device: ElkGarageDoorDevice) {
    device.name =
      typeof device.name !== 'undefined'
        ? device.name
        : `Garage door ${device.id}`;
    const uuid = this.api.hap.uuid.generate(`garageDoor${device.id}`);
    this.getOrCreateHandler(uuid, device.name, 'garage door', device, (accessory) => {
      const door = new ElkGarageDoor(this, accessory);
      this.garageDoorAccessories.push(door);
      return door;
    });
  }

  /**
   * Throws HomeKit's "No Response" error unless the panel is connected and startup has completed, so the Home app
   * doesn't show stale state or accept commands during an outage. Call first in every onGet/onSet handler.
   */
  assertAvailable(): void {
    if (!this.available) {
      this.log.debug('Answered a HomeKit request with No Response because the panel is not connected');
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  /**
   * Starts a connection to the Elk M1. The outcome arrives as a 'connected', or 'error'/'end', event.
   */
  connect() {
    if (this.connecting || this.connected) {
      this.log.debug('connect() called while already connecting or connected; ignoring');
      return;
    }

    this.connecting = true;
    this.log.info('Attempting to connect to Elk M1');
    try {
      this.elk.connect();
    } catch (err) {
      // e.g. an invalid address or port in the configuration
      this.log.error(`Unable to start connection to Elk M1: ${describeError(err)}`);
      this.handleDisconnect();
    }
  }

  /**
   * Single place that handles a lost or failed connection: closes it, clears the connection state, and schedules
   * exactly one reconnect with exponential backoff. Safe to call repeatedly; extra calls while a reconnect is
   * pending are ignored.
   */
  private handleDisconnect() {
    this.connected = false;
    this.connecting = false;
    if (this.available) {
      this.available = false;
      this.log.warn('Lost connection to Elk M1; accessories will show No Response in HomeKit until it reconnects');
    }
    // Close whatever is left of the connection. Does not emit 'end'.
    this.elk.disconnect();

    if (this.retryTimer) {
      return;
    }
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, this.maxRetryDelay);
    this.log.info(`Reconnecting to Elk M1 in ${delay / 1000}s`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.connect();
    }, delay);
  }

  /**
   * Returns the handler for the accessory with this UUID. The accessory is restored from cache or created, and its
   * handler constructed, only the first time; later calls (after a reconnect) return the same handler, so panel
   * event listeners are never duplicated.
   */
  private getOrCreateHandler<T>(
    uuid: string,
    name: string,
    kind: string,
    device: object,
    createHandler: (accessory: PlatformAccessory) => T,
  ): T {
    const existingHandler = this.handlers.get(uuid);
    if (existingHandler) {
      return existingHandler as T;
    }

    let handler: T;
    const cachedAccessory = this.accessories.find((accessory) => accessory.UUID === uuid);
    if (cachedAccessory) {
      this.log.info(`Restoring existing ${kind} from cache:`, cachedAccessory.displayName);
      cachedAccessory.context.device = device;
      handler = createHandler(cachedAccessory);
    } else {
      this.log.info(`Adding new ${kind}:`, name);
      const accessory = new this.api.platformAccessory(name, uuid);
      accessory.context.device = device;
      handler = createHandler(accessory);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.push(accessory);
    }
    this.handlers.set(uuid, handler);
    return handler;
  }
}
