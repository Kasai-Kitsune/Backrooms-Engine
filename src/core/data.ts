// Loads the JSON data layer (kits, props, errors, config, sites).
import configJson from '../../data/config.json';
import errorsJson from '../../data/errors.json';
import propsJson from '../../data/props.json';
import sitesJson from '../../data/sites.json';
import commonJson from '../../data/kits/common_backrooms.json';
import officeJson from '../../data/kits/office_retail.json';
import serviceJson from '../../data/kits/service_industrial.json';
import poolJson from '../../data/kits/pool_rooms.json';
import outsideJson from '../../data/kits/false_outside.json';
import type {
  ErrorsData,
  FunctionRules,
  KitDef,
  KitId,
  PropsData,
  RoomFunction,
  SitesData,
  WorldConfig,
} from './types';

export const config = configJson as unknown as WorldConfig;
export const errorsData = errorsJson as unknown as ErrorsData;
export const propsData = propsJson as unknown as PropsData;
export const sitesData = sitesJson as unknown as SitesData;

export const KIT_IDS: KitId[] = [
  'common_backrooms',
  'office_retail',
  'service_industrial',
  'pool_rooms',
  'false_outside',
];

export const kits: Record<KitId, KitDef> = {
  common_backrooms: commonJson as unknown as KitDef,
  office_retail: officeJson as unknown as KitDef,
  service_industrial: serviceJson as unknown as KitDef,
  pool_rooms: poolJson as unknown as KitDef,
  false_outside: outsideJson as unknown as KitDef,
};

export function kitById(id: KitId): KitDef {
  return kits[id];
}

/** Size limits that decide which room functions fit which rooms. */
export const FUNCTION_RULES: Record<RoomFunction, FunctionRules> = {
  office: { minArea: 40, maxArea: 900 },
  meeting_room: { minArea: 50, maxArea: 420 },
  break_room: { minArea: 36, maxArea: 260 },
  stockroom: { minArea: 40, maxArea: 600 },
  restroom: { minArea: 20, maxArea: 180 },
  janitor_closet: { minArea: 9, maxArea: 90 },
  electrical_room: { minArea: 16, maxArea: 140 },
  loading_bay: { minArea: 120, maxArea: 1400, minSide: 9 },
  stairwell: { minArea: 24, maxArea: 180 },
  corridor: { minArea: 30, maxArea: 400 },
  lobby: { minArea: 80, maxArea: 1400 },
  store_floor: { minArea: 180, maxArea: 1800, minSide: 9 },
  checkout: { minArea: 36, maxArea: 240 },
  pool_hall: { minArea: 200, maxArea: 3600 },
  locker_room: { minArea: 60, maxArea: 420 },
};

export const ROOM_FUNCTIONS: RoomFunction[] = Object.keys(FUNCTION_RULES) as RoomFunction[];

/** Functions that give a reason for a room to have only one door. */
export const DEAD_END_FUNCTIONS: RoomFunction[] = [
  'restroom',
  'janitor_closet',
  'electrical_room',
  'stockroom',
  'stairwell',
];
