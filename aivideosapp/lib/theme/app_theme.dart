import 'package:flutter/material.dart';

/// Vibrant Light Blue -> Pink -> Reddish palette matching the ClipFlow AI web design.
class AppColors {
  static const Color bgBlue = Color(0xFFDBEAFE);
  static const Color bgPink = Color(0xFFFCE7F3);
  static const Color bgRedBlush = Color(0xFFFFE4E6);

  static const Color surface = Color(0xEBFFFFFF); // Frosted white card
  static const Color surfaceSolid = Color(0xFFFFFFFF);
  static const Color borderPink = Color(0x33EC4899);
  static const Color borderBlue = Color(0x382563EB);

  static const Color textPrimary = Color(0xFF1E1B4B);
  static const Color textSecondary = Color(0xFF475569);
  static const Color textMuted = Color(0xFF64748B);

  static const Color accentBlue = Color(0xFF2563EB);
  static const Color accentPink = Color(0xFFEC4899);
  static const Color accentRed = Color(0xFFF43F5E);
  static const Color accentGreen = Color(0xFF059669);
  static const Color accentAmber = Color(0xFFD97706);

  static const Color greenSoft = Color(0xFFECFDF5);
  static const Color blueSoft = Color(0xFFEFF6FF);
  static const Color pinkSoft = Color(0xFFFDF2F8);
  static const Color redSoft = Color(0xFFFFF1F2);

  static const LinearGradient pageGradient = LinearGradient(
    begin: Alignment.topLeft,
    end: Alignment.bottomRight,
    colors: [bgBlue, bgPink, bgRedBlush],
    stops: [0.0, 0.52, 1.0],
  );

  static const LinearGradient primaryGradient = LinearGradient(
    begin: Alignment.topLeft,
    end: Alignment.bottomRight,
    colors: [accentBlue, accentPink, accentRed],
    stops: [0.0, 0.55, 1.0],
  );
}

class AppTheme {
  static ThemeData build() {
    final base = ThemeData(
      useMaterial3: true,
      brightness: Brightness.light,
      colorScheme: ColorScheme.fromSeed(
        seedColor: AppColors.accentPink,
        primary: AppColors.accentBlue,
        secondary: AppColors.accentPink,
        tertiary: AppColors.accentRed,
        surface: AppColors.surfaceSolid,
      ),
      scaffoldBackgroundColor: Colors.transparent,
    );

    return base.copyWith(
      textTheme: base.textTheme.apply(
        bodyColor: AppColors.textPrimary,
        displayColor: AppColors.textPrimary,
      ),
      appBarTheme: const AppBarTheme(
        backgroundColor: Color(0xD9FFFFFF),
        foregroundColor: AppColors.textPrimary,
        elevation: 0,
        scrolledUnderElevation: 0,
        centerTitle: false,
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: AppColors.surfaceSolid,
        contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        hintStyle: const TextStyle(color: AppColors.textMuted, fontSize: 14),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(12),
          borderSide: const BorderSide(color: AppColors.borderBlue),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(12),
          borderSide: const BorderSide(color: AppColors.accentPink, width: 1.6),
        ),
      ),
      navigationBarTheme: NavigationBarThemeData(
        backgroundColor: const Color(0xF2FFFFFF),
        indicatorColor: AppColors.pinkSoft,
        labelTextStyle: WidgetStateProperty.resolveWith((states) {
          final selected = states.contains(WidgetState.selected);
          return TextStyle(
            fontSize: 12,
            fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
            color: selected ? AppColors.accentPink : AppColors.textMuted,
          );
        }),
        iconTheme: WidgetStateProperty.resolveWith((states) {
          final selected = states.contains(WidgetState.selected);
          return IconThemeData(
            color: selected ? AppColors.accentPink : AppColors.textMuted,
          );
        }),
      ),
      snackBarTheme: SnackBarThemeData(
        behavior: SnackBarBehavior.floating,
        backgroundColor: AppColors.textPrimary,
        contentTextStyle: const TextStyle(color: Colors.white, fontWeight: FontWeight.w500),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
      ),
    );
  }
}
