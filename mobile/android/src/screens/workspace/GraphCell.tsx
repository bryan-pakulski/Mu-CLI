// One commit row's slice of the flow graph (web workspace.js rowSvg): lane lines in and out of
// the row and the commit's node. Lane colours are the Wash pigments.

import React from 'react';
import Svg, { Circle, Path } from 'react-native-svg';
import { useTheme } from '../../theme/ThemeContext';
import type { PigmentName } from '../../theme/tokens';
import { segPath, type GraphRow } from './graph';

export const LANE_PIGMENTS: PigmentName[] = ['lagoon', 'apricot', 'lilac', 'meadow', 'rose', 'sky', 'sun'];
export const LANE_STEP = 12;
export const ROW_HEIGHT = 36;

export function GraphCell({ row, lanes }: { row: GraphRow; lanes: number }) {
  const { colors } = useTheme();
  const colour = (i: number) => colors.pigment[LANE_PIGMENTS[i % LANE_PIGMENTS.length]].pigment;
  const width = Math.max(1, lanes) * LANE_STEP;
  const cx = LANE_STEP / 2 + row.lane * LANE_STEP;
  return (
    <Svg width={width} height={ROW_HEIGHT} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {row.segs.map((s, i) => (
        <Path key={i} d={segPath(s, LANE_STEP, ROW_HEIGHT)} stroke={colour(s.colour)} strokeWidth={2} fill="none" strokeLinecap="round" />
      ))}
      <Circle cx={cx} cy={ROW_HEIGHT / 2} r={4.5} stroke={colour(row.colour)} strokeWidth={2}
        fill={row.merge ? colors.surface : colour(row.colour)} />
    </Svg>
  );
}
