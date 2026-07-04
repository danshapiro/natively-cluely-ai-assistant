import React from 'react';
import iagoIcon from '../assets/icon.png';

/**
 * Compatibility wrapper for the app icon. The exported name is kept so older
 * settings components do not need to be rewired.
 */
export const IagoLogoMark: React.FC<{
    size?: number;
    className?: string;
}> = ({ size = 18, className = '' }) => (
    <img
        src={iagoIcon}
        alt=""
        aria-hidden="true"
        width={size}
        height={size}
        className={className}
        draggable={false}
        style={{ width: size, height: size, objectFit: 'contain' }}
    />
);
