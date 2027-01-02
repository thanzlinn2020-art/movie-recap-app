/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        emeralddeep: "#071f17",
        emeraldpanel: "#0e4634",
        gold: "#d9a441",
        goldlight: "#f0c66d",
        cream: "#f4efe2",
      },
      fontFamily: {
        myanmar: ['"Noto Sans Myanmar"', "Padauk", "system-ui", "sans-serif"],
      },
    },
  },
  plugins: [],
};
