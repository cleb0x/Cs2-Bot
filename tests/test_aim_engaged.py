"""Unit tests of cs2bot/stats/aim_engaged.py (the engaged aim measurements, no data needed)."""
import numpy as np

from cs2bot.stats import aim_engaged as AE


def test_acf_second_order_regimes_are_continuous():
    tau = np.linspace(0, 0.5, 11)
    for w in (5.0, 10.0, 20.0):
        a = AE.acf_second_order(tau, w, 1.0)
        assert np.allclose(AE.acf_second_order(tau, w, 1.0 + 1e-4), a, atol=1e-3)
        assert np.allclose(AE.acf_second_order(tau, w, 1.0 - 1e-4), a, atol=1e-3)
        assert abs(a[0] - 1) < 1e-12


def test_expected_run_stats_match_simulation():
    rng = np.random.default_rng(0)
    lengths = rng.integers(12, 60, 3000)
    w, z = 10.0, 1.2
    sim = AE.simulate_second_order(lengths, w, z, rng)
    S = AE.run_stats(sim)
    E = AE.run_stats_expected(lengths, lambda k: AE.acf_second_order(k / AE.TPS, w, z))
    assert abs(S[0] / E[0] - 1) < 0.03
    assert abs(S[1] / E[1] - 1) < 0.05
    assert np.allclose(S[2][:6], E[2][:6], atol=0.03)
    assert np.allclose(S[3][:3], E[3][:3], atol=0.04)


def test_discretization_is_stationary_with_unit_variance():
    Phi, Q = AE.discretize_second_order(9.0, 1.2)
    Sig = np.diag([1.0, 81.0])
    assert np.allclose(Phi @ Sig @ Phi.T + Q, Sig, atol=1e-6)


def test_yaw_reversals_counts_sign_changes_above_threshold():
    t = np.arange(64)
    # a 4 Hz oscillation of +-2 deg: speed peaks at 2*pi*4*2 = 50 deg/s, two reversals per period
    x = 2 * np.sin(2 * np.pi * 4 * t / 64)
    n, T = AE.yaw_reversals([x])
    assert 6 <= n <= 8 and abs(T - 1) < 1e-9
    n, _ = AE.yaw_reversals([0.1 * x])          # 5 deg/s: below the 20 deg/s threshold
    assert n == 0


def test_subtick_min_finds_the_closest_approach():
    # the error crosses from (-10, 2) to (10, 2): closest at the middle of the tick, 2 units
    e, s = AE.subtick_min(np.array([-10.0]), np.array([2.0]), np.array([10.0]), np.array([2.0]))
    assert abs(e[0] - 2) < 1e-9 and abs(s[0] - 0.5) < 1e-9
    # moving away: the start is the closest
    e, s = AE.subtick_min(np.array([1.0]), np.array([0.0]), np.array([5.0]), np.array([0.0]))
    assert abs(e[0] - 1) < 1e-9 and s[0] == 0


def test_knot_index_interpolates_and_clamps():
    k = [0, 10, 30]
    i, f = AE.knot_index(np.array([-5.0, 5.0, 20.0, 99.0]), k)
    assert list(i) == [0, 0, 1, 1]
    assert np.allclose(f, [0.0, 0.5, 0.5, 1.0])


def test_wish_along_velocity_signs():
    yaw = np.array([0.0, 0.0, 90.0])
    # forward key at yaw 0 moving +x: pushing; back key: counter-strafe; right key at yaw 90 (points +x) moving +x
    keys = np.array([1, 2, 8], dtype=np.uint8)
    a = AE.wish_along_velocity(keys, yaw, np.array([200.0, 200.0, 200.0]), np.array([0.0, 0.0, 0.0]))
    assert a[0] > 0.99 and a[1] < -0.99 and a[2] > 0.99
