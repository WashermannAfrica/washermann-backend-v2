import { haversineKm, proximityScore } from './assignment-scoring.util';

/**
 * Hybrid (Option C) area-reconciliation: the area filter gates eligibility, and
 * this proximity signal orders the eligible reps by distance from their saved
 * operating location to the order's pickup point. These tests pin the maths.
 */
describe('assignment-scoring util', () => {
  const pickup = { lat: 6.5244, lng: 3.3792 }; // Lagos

  describe('haversineKm', () => {
    it('is ~0 for the same point', () => {
      expect(haversineKm(pickup, pickup)).toBeCloseTo(0, 5);
    });

    it('is ~111.2 km for one degree of longitude at the equator', () => {
      expect(haversineKm({ lat: 0, lng: 0 }, { lat: 0, lng: 1 })).toBeCloseTo(
        111.19,
        1,
      );
    });

    it('is symmetric', () => {
      const a = { lat: 6.5, lng: 3.3 };
      const b = { lat: 6.6, lng: 3.5 };
      expect(haversineKm(a, b)).toBeCloseTo(haversineKm(b, a), 9);
    });
  });

  describe('proximityScore (D)', () => {
    const cap = 15;

    it('is 1 at the pickup point', () => {
      expect(
        proximityScore(
          pickup,
          { latitude: pickup.lat, longitude: pickup.lng },
          cap,
        ),
      ).toBeCloseTo(1, 6);
    });

    it('falls as distance grows (nearer scores higher than farther)', () => {
      const near = proximityScore(
        pickup,
        { latitude: 6.525, longitude: 3.38 },
        cap,
      );
      const far = proximityScore(
        pickup,
        { latitude: 6.6, longitude: 3.5 },
        cap,
      );
      expect(near).toBeGreaterThan(far);
    });

    it('clamps to 0 at or beyond the cap', () => {
      // A point well over 15 km away.
      expect(
        proximityScore(pickup, { latitude: 6.9, longitude: 3.8 }, cap),
      ).toBe(0);
    });

    it('is a neutral 0.5 when the order has no pickup coordinates', () => {
      expect(
        proximityScore(null, { latitude: 6.52, longitude: 3.37 }, cap),
      ).toBe(0.5);
    });

    it('is a neutral 0.5 when the rep has no saved location', () => {
      expect(
        proximityScore(pickup, { latitude: null, longitude: null }, cap),
      ).toBe(0.5);
      expect(
        proximityScore(pickup, { latitude: 6.5, longitude: null }, cap),
      ).toBe(0.5);
    });

    it('places the neutral fallback between a near and a far rep', () => {
      const near = proximityScore(
        pickup,
        { latitude: 6.525, longitude: 3.38 },
        cap,
      );
      const far = proximityScore(
        pickup,
        { latitude: 6.9, longitude: 3.8 },
        cap,
      );
      const neutral = proximityScore(
        pickup,
        { latitude: null, longitude: null },
        cap,
      );
      expect(neutral).toBeGreaterThan(far);
      expect(neutral).toBeLessThan(near);
    });
  });
});
