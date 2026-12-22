// Small type shared by the observation tracker and the walk prototype.
export interface CameraView {
  x: number; // world meters
  y: number;
  angle: number; // radians
  fov: number; // radians, full cone
  range: number; // meters
}
