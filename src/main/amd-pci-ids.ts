/**
 * PCI device ids of AMD GPUs by gfx target, from the PCI ID Repository (pci.ids).
 *
 * Windows itself does not know gfx targets. AMD's driver does, but reading them takes the `clinfo` tool it installs,
 * which is missing until that driver is. Adapter names are no substitute: many integrated GPUs of different generations
 * are all called "AMD Radeon(TM) Graphics".
 */
const PCI_DEVICE_IDS_BY_GFX_TARGET: Record<string, string[]> = {
  // RDNA 1: Navi 10, 12, 14
  gfx1010: ['7310', '7312', '7319', '731b', '731f'],
  gfx1011: ['7360', '7362'],
  gfx1012: ['7340', '7341', '7347', '734f'],
  // RDNA 2: Navi 21, 22, 23, Van Gogh, Navi 24, Rembrandt, Raphael / Granite Ridge
  gfx1030: ['73a1', '73a2', '73a3', '73a5', '73ab', '73ae', '73af', '73bf'],
  gfx1031: ['73c3', '73ce', '73df'],
  gfx1032: ['73e0', '73e1', '73e3', '73ef', '73ff'],
  gfx1033: ['1435', '163f'],
  gfx1034: ['7421', '7422', '7423', '7424', '743f'],
  gfx1035: ['164d', '1681'],
  gfx1036: ['13c0', '164e'],
  // RDNA 3: Navi 31, 32, 33, Phoenix / Hawk Point
  gfx1100: ['7448', '7449', '744a', '744b', '744c', '745e'],
  gfx1101: ['7460', '7461', '7470', '747e'],
  gfx1102: ['7480', '7481', '7483', '7487', '7489', '748b', '7499', '749f'],
  gfx1103: ['15bf', '15c8', '1900', '1901'],
  // RDNA 3.5: Strix Point, Strix Halo (Ryzen AI Max), Krackan Point, Krackan Point 2
  gfx1150: ['150e'],
  gfx1151: ['1586'],
  gfx1152: ['1114'],
  gfx1153: ['1902'],
  // RDNA 4: Navi 44, 48
  gfx1200: ['7590'],
  gfx1201: ['7550', '7551'],
};

const GFX_TARGET_BY_PCI_DEVICE_ID = new Map(
  Object.entries(PCI_DEVICE_IDS_BY_GFX_TARGET).flatMap(([gfxTarget, ids]) => ids.map((id) => [id, gfxTarget] as const))
);

/** The gfx target of the AMD GPU with the given PCI device id (four lowercase hex digits), if it is a known one. */
export const getGfxTargetForPciDevice = (deviceId: string): string | undefined =>
  GFX_TARGET_BY_PCI_DEVICE_ID.get(deviceId);
