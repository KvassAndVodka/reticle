import '@testing-library/jest-dom/vitest';

// jsdom has no canvas and logs an error for each call. Without one, Pele uses built-in font metrics.
HTMLCanvasElement.prototype.getContext = () => null;
